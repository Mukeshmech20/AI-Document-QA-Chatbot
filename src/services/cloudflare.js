import { fail } from '../errors.js';

export const CLOUDFLARE_CHAT_MODEL = '@cf/ibm-granite/granite-4.0-h-micro';
export const CLOUDFLARE_EMBEDDING_MODEL = '@cf/baai/bge-small-en-v1.5';
/** Output sizes of the embedding models this app knows. BGE Small EN v1.5 produces 384-dimensional vectors. */
export const EMBEDDING_DIMENSIONS = { [CLOUDFLARE_EMBEDDING_MODEL]: 384 };

const ACCOUNT_ID = /^[a-f0-9]{32}$/i;
const BATCH = 50; // the embeddings endpoint accepts up to 100 texts per request; 50 keeps requests small

/**
 * Client for Cloudflare Workers AI through its OpenAI-compatible endpoint:
 *   https://api.cloudflare.com/client/v4/accounts/{ACCOUNT_ID}/ai/v1   (POST /embeddings, POST /chat/completions)
 *
 * Zero-cost rules built into this client:
 *  - It talks to Cloudflare only. There is no other provider and no automatic fallback.
 *  - It never retries. When the free daily allocation (or a rate limit) is used up, the request fails with a clear
 *    message and processing stops. Nothing here can enable billing; a Workers Free account simply stops at the limit.
 *  - The API token is read from the server environment, sent only in the Authorization header and removed from every
 *    error message before it can reach a log or a browser.
 */
export function cloudflare(env = process.env) {
  const accountId = String(env.CLOUDFLARE_ACCOUNT_ID ?? '').trim();
  const token = String(env.CLOUDFLARE_API_TOKEN ?? '').trim();
  const chatModel = env.CHAT_MODEL || CLOUDFLARE_CHAT_MODEL;
  const embeddingModel = env.EMBEDDING_MODEL || CLOUDFLARE_EMBEDDING_MODEL;
  // CLOUDFLARE_API_BASE_URL exists only so the automated tests can point the client at a local fake server.
  const baseUrl = (env.CLOUDFLARE_API_BASE_URL || `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/ai/v1`).replace(/\/$/, '');
  const chatTimeout = +env.CLOUDFLARE_TIMEOUT_MS || 60000;
  const embedTimeout = +env.CLOUDFLARE_EMBED_TIMEOUT_MS || 30000;
  const maxOutput = +env.CHAT_MAX_TOKENS || 900;
  const embedMaxChars = +env.EMBED_MAX_CHARS || 2000; // BGE reads at most 512 tokens
  const embedDim = EMBEDDING_DIMENSIONS[embeddingModel]; // undefined for models this app does not know
  const accountOk = Boolean(env.CLOUDFLARE_API_BASE_URL) || ACCOUNT_ID.test(accountId);
  const configured = Boolean(token) && accountOk;
  let jsonMode = true; // asks for a JSON reply; switched off for good if the model rejects response_format

  const redact = text => String(text ?? '').split(token || '\u0000').join('[redacted]');

  const setupProblem = () => {
    if (!accountId && !env.CLOUDFLARE_API_BASE_URL) return 'Configuration required: set CLOUDFLARE_ACCOUNT_ID on the server.';
    if (!accountOk) return 'Configuration required: CLOUDFLARE_ACCOUNT_ID must be the 32-character account ID from the Cloudflare dashboard.';
    if (!token) return 'Configuration required: set CLOUDFLARE_API_TOKEN on the server.';
    return null;
  };

  /** One POST. Returns { status, ok, body }. Network failures become readable errors. */
  async function post(path, body, timeout) {
    const missing = setupProblem();
    if (missing) throw fail(503, missing);
    let res;
    try {
      res = await fetch(baseUrl + path, {
        method: 'POST', signal: AbortSignal.timeout(timeout),
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      });
    } catch (e) {
      if (e?.name === 'TimeoutError') throw fail(504, `Cloudflare Workers AI did not answer within ${Math.round(timeout / 1000)} seconds. Try again.`);
      throw fail(502, 'Could not reach Cloudflare Workers AI. Check the server\'s internet connection and try again.');
    }
    const text = await res.text().catch(() => '');
    let json = null;
    try { json = JSON.parse(text); } catch { /* not JSON */ }
    return { status: res.status, ok: res.ok, body: json };
  }

  /** Cloudflare reports errors as { errors: [{ code, message }] } (native) or { error: { message } } (OpenAI style). */
  const detail = res => {
    const e = res.body?.errors?.[0] ?? res.body?.error ?? {};
    return { code: Number(e.code) || null, message: redact(typeof e === 'string' ? e : e.message ?? '').slice(0, 200) };
  };

  function problem(res, what) {
    const { code, message } = detail(res);
    if (res.status === 429 || code === 3036) {
      return code === 3036 || /daily|neurons|allocation/i.test(message)
        ? fail(429, 'The free Cloudflare Workers AI daily allocation is used up. Nothing was charged. It resets at 00:00 UTC; try again after that.')
        : fail(429, 'Cloudflare Workers AI is rate limiting requests. Wait a minute and try again.');
    }
    if (res.status === 401) return fail(502, 'Cloudflare rejected the API token (HTTP 401). Check CLOUDFLARE_API_TOKEN on the server.');
    if (res.status === 403) {
      return code === 5035
        ? fail(502, `The model "${what}" needs a paid Cloudflare plan. This app only uses free models: check CHAT_MODEL and EMBEDDING_MODEL.`)
        : fail(502, 'Cloudflare denied the request (HTTP 403). The API token needs the "Workers AI" permission for this account.');
    }
    if (res.status === 404 || code === 5007) return fail(502, `Cloudflare does not know the model "${what}". Check CHAT_MODEL and EMBEDDING_MODEL.`);
    if (code === 3040 || res.status === 503) return fail(503, 'Cloudflare Workers AI is temporarily out of capacity. Try again in a moment.');
    return fail(502, `Cloudflare Workers AI request failed (HTTP ${res.status}${code ? `, code ${code}` : ''}).`);
  }

  const checkVector = v => {
    if (!Array.isArray(v) || !v.length || !v.every(Number.isFinite)) throw fail(502, 'Cloudflare returned an invalid embedding.');
    if (embedDim && v.length !== embedDim) throw fail(502, `Cloudflare returned a ${v.length}-dimensional embedding; ${embeddingModel} must return ${embedDim}.`);
    return v;
  };

  async function embedBatch(texts) {
    const res = await post('/embeddings', { model: embeddingModel, input: texts.map(t => String(t).slice(0, embedMaxChars)) }, embedTimeout);
    if (!res.ok) throw problem(res, embeddingModel);
    const rows = res.body?.data;
    if (!Array.isArray(rows) || rows.length !== texts.length) throw fail(502, 'Cloudflare returned an unexpected embedding response.');
    return [...rows].sort((a, b) => (a.index ?? 0) - (b.index ?? 0)).map(r => checkVector(r.embedding));
  }

  async function chat(messages) {
    const request = { model: chatModel, messages, temperature: 0, max_tokens: maxOutput };
    let res = await post('/chat/completions', jsonMode ? { ...request, response_format: { type: 'json_object' } } : request, chatTimeout);
    // A model that does not support response_format answers 400/422. Asking again without it costs nothing; remember the answer.
    if (jsonMode && (res.status === 400 || res.status === 422) && /response_format|json/i.test(JSON.stringify(res.body ?? ''))) {
      jsonMode = false;
      res = await post('/chat/completions', request, chatTimeout);
    }
    if (!res.ok) throw problem(res, chatModel);
    const content = res.body?.choices?.[0]?.message?.content;
    const text = typeof content === 'string' ? content : content == null ? '' : JSON.stringify(content);
    if (!text.trim()) throw fail(502, 'Cloudflare returned an empty reply. Try again.');
    return text.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  }

  return {
    provider: 'cloudflare',
    embedModel: `cloudflare:${embeddingModel}`,
    embedDim,
    chatModel,
    embeddingModel,
    configured,

    async embed(texts) {
      const vectors = [];
      for (let i = 0; i < texts.length; i += BATCH) vectors.push(...await embedBatch(texts.slice(i, i + BATCH)));
      const size = vectors[0]?.length;
      if (vectors.some(v => v.length !== size)) throw fail(502, 'Cloudflare returned embeddings of different sizes.');
      return vectors;
    },
    chat,

    /** Makes NO network call (so it never uses free quota): reports whether the server has credentials. */
    async status() {
      const problemText = setupProblem();
      return { reachable: null, message: problemText ?? 'Cloudflare credentials are set. Ask a question to use Workers AI.' };
    },
    /** A real tiny request to each model (uses a few neurons). Protected by the administrator token when hosted. */
    async check() {
      await this.embed(['ping']);
      await chat([{ role: 'user', content: 'Reply with the JSON object {"supported":true,"answer":"ok","citations":[]}' }]);
    }
  };
}
