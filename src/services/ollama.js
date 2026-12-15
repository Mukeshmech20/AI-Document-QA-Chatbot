import { fail } from '../errors.js';

const ANSWER_SCHEMA = {
  type: 'object',
  properties: {
    supported: { type: 'boolean' },
    answer: { type: 'string' },
    citations: { type: 'array', items: { type: 'integer' } }
  },
  required: ['supported', 'answer', 'citations']
};

const sameModel = (installed, wanted) => installed === wanted || installed === `${wanted}:latest` || (!wanted.includes(':') && installed.split(':')[0] === wanted);
const think = /<think>[\s\S]*?<\/think>/gi; // reasoning models print their thoughts before the answer

/**
 * Client for a local Ollama server (https://ollama.com). No API key is involved and nothing leaves the machine.
 *  - embeddings: /api/embed (batched), falling back to the older /api/embeddings
 *  - chat: /api/chat with a JSON-schema `format`, falling back to plain JSON mode and then to free text
 * The reply text is returned as-is; services/structured.js turns it into a validated answer.
 */
export function ollama(env = process.env) {
  const baseUrl = (env.OLLAMA_BASE_URL || 'http://127.0.0.1:11434').replace(/\/$/, '');
  const embedName = env.OLLAMA_EMBEDDING_MODEL || 'nomic-embed-text';
  const chatModel = env.OLLAMA_CHAT_MODEL || 'llama3.2:3b';
  const chatTimeout = +env.OLLAMA_TIMEOUT_MS || 240000;
  const embedTimeout = +env.OLLAMA_EMBED_TIMEOUT_MS || 120000;
  const numCtx = +env.OLLAMA_NUM_CTX || 8192;
  let batchEmbedding = true; // flips to false on Ollama versions that only have /api/embeddings

  /** Sends a request; returns { status, body }. Network problems become readable errors. */
  async function send(path, body, timeout, method = 'POST') {
    let res;
    try {
      res = await fetch(`${baseUrl}${path}`, { method, signal: AbortSignal.timeout(timeout), headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
    } catch (e) {
      if (e?.name === 'TimeoutError') throw fail(504, `Ollama did not answer within ${Math.round(timeout / 1000)} seconds. The model may still be loading; try again, or use a smaller model (OLLAMA_TIMEOUT_MS raises the limit).`);
      throw fail(502, `Could not connect to Ollama at ${baseUrl}. Start it (open the Ollama app or run "ollama serve") and try again.`);
    }
    const text = await res.text().catch(() => '');
    let json = null;
    try { json = JSON.parse(text); } catch { /* not JSON */ }
    return { status: res.status, ok: res.ok, body: json, text };
  }

  const problem = (res, model) => {
    const detail = String(res.body?.error ?? '');
    if (res.status === 404 || /not found/i.test(detail)) return fail(502, `The Ollama model "${model}" is not installed. Run: ollama pull ${model}`);
    return fail(502, `Ollama request failed (HTTP ${res.status})${detail ? `: ${detail.slice(0, 200)}` : ''}.`);
  };

  const checkVector = v => {
    if (!Array.isArray(v) || !v.length || !v.every(Number.isFinite)) throw fail(502, 'Ollama returned an invalid embedding.');
    return v;
  };

  async function embedBatch(texts) {
    if (batchEmbedding) {
      const res = await send('/api/embed', { model: embedName, input: texts, truncate: true, keep_alive: '10m' }, embedTimeout);
      if (res.ok && Array.isArray(res.body?.embeddings) && res.body.embeddings.length === texts.length) return res.body.embeddings.map(checkVector);
      if (res.ok) throw fail(502, 'Ollama returned an unexpected embedding response.');
      if (res.status !== 404 || /model/i.test(String(res.body?.error ?? ''))) throw problem(res, embedName);
      batchEmbedding = false; // an older Ollama without /api/embed
    }
    const vectors = [];
    for (const prompt of texts) {
      const res = await send('/api/embeddings', { model: embedName, prompt, keep_alive: '10m' }, embedTimeout);
      if (!res.ok) throw problem(res, embedName);
      vectors.push(checkVector(res.body?.embedding));
    }
    return vectors;
  }

  async function chat(messages) {
    const base = { model: chatModel, messages, stream: false, keep_alive: '10m', options: { temperature: 0, num_ctx: numCtx } };
    let res;
    for (const format of [ANSWER_SCHEMA, 'json', undefined]) {
      res = await send('/api/chat', { ...base, format }, chatTimeout);
      // An Ollama version that does not know this kind of `format` answers 400; try the next simpler one.
      if (res.status === 400 && /format/i.test(res.text)) continue;
      break;
    }
    if (!res.ok) throw problem(res, chatModel);
    const content = String(res.body?.message?.content ?? '').replace(think, '').trim();
    if (!content) throw fail(502, 'Ollama returned an empty reply. Try again, or try a different chat model.');
    return content;
  }

  return {
    provider: 'ollama',
    embedModel: `ollama:${embedName}`,
    chatModel,
    configured: true, // no key needed

    async embed(texts) {
      const vectors = [];
      const dimension = () => vectors[0]?.length;
      for (let i = 0; i < texts.length; i += 16) {
        for (const v of await embedBatch(texts.slice(i, i + 16))) {
          if (dimension() && v.length !== dimension()) throw fail(502, 'Ollama returned embeddings of different sizes.');
          vectors.push(v);
        }
      }
      return vectors;
    },
    chat,

    /** Is Ollama running, and are both models installed? Never throws. */
    async status() {
      try {
        const res = await send('/api/tags', undefined, 5000, 'GET');
        if (!res.ok) return { reachable: false, message: `Ollama answered HTTP ${res.status}.` };
        const installed = (res.body?.models ?? []).map(m => m.name);
        const missing = [chatModel, embedName].filter(m => !installed.some(i => sameModel(i, m)));
        return { reachable: true, installed, missing, message: missing.length ? `Missing model${missing.length > 1 ? 's' : ''}: ${missing.join(', ')}. Run: ${missing.map(m => `ollama pull ${m}`).join(' && ')}` : 'Ollama is running and both models are installed.' };
      } catch (e) {
        return { reachable: false, message: e.message };
      }
    },
    /** Verifies the full path with a real tiny request to each model. Throws a readable error on failure. */
    async check() {
      await this.embed(['ping']);
      await chat([{ role: 'user', content: 'Reply with the JSON object {"supported":true,"answer":"ok","citations":[]}' }]);
    }
  };
}
