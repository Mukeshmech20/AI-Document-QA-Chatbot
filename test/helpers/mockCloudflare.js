// A local fake of the Cloudflare Workers AI OpenAI-compatible API
// (/client/v4/accounts/{id}/ai/v1/embeddings and /chat/completions).
// The application's REAL Cloudflare client talks to it over HTTP, so request building, auth headers,
// batching and response parsing are exercised. Nothing here contacts Cloudflare.
import http from 'node:http';

const STOP = new Set('the and for are was were with that this from what when where which who how does did about into has have had its not but can will per'.split(' '));
export const tokens = text => (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter(w => w.length > 2 && !STOP.has(w));
const vocab = new Map(); // word -> dimension, so different words never collide

/** Deterministic bag-of-words "embedding": texts that share words get a high cosine similarity. */
export function embedText(text, dim = 384) {
  const v = new Array(dim).fill(0);
  for (const t of tokens(text)) {
    if (!vocab.has(t)) vocab.set(t, vocab.size);
    v[vocab.get(t) % dim] += 1; // words beyond the vector size share a slot (hashing trick)
  }
  return v;
}

export const ACCOUNT = '0123456789abcdef0123456789abcdef';

export async function startMockCloudflare({ token = 'cf-test-token-not-real' } = {}) {
  const requests = [];
  let gate = null, embedFailure = null, chatFailure = null, chatReply = null, embedDim = 384, jsonModeSupported = true;
  const server = http.createServer(async (req, res) => {
    let raw = ''; for await (const part of req) raw += part;
    const body = raw ? JSON.parse(raw) : {};
    requests.push({ path: req.url, authorization: req.headers.authorization, body });
    const send = (status, json) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(json)); };
    const prefix = `/client/v4/accounts/${ACCOUNT}/ai/v1`;
    if (req.headers.authorization !== `Bearer ${token}`) return send(401, { success: false, errors: [{ code: 10000, message: 'Authentication error' }] });
    if (req.url === `${prefix}/embeddings`) {
      if (gate) await gate.promise;
      if (embedFailure) return send(embedFailure.status, { success: false, errors: [{ code: embedFailure.code, message: embedFailure.message }] });
      if (body.model !== '@cf/baai/bge-small-en-v1.5') return send(400, { success: false, errors: [{ code: 5007, message: `No such model ${body.model} or task` }] });
      return send(200, { object: 'list', data: body.input.map((t, index) => ({ object: 'embedding', index, embedding: embedText(t, embedDim) })) });
    }
    if (req.url === `${prefix}/chat/completions`) {
      if (chatFailure) return send(chatFailure.status, { success: false, errors: [{ code: chatFailure.code, message: chatFailure.message }] });
      if (body.response_format && !jsonModeSupported) return send(400, { success: false, errors: [{ code: 5006, message: 'response_format is not supported' }] });
      const wrap = reply => send(200, { choices: [{ message: { role: 'assistant', content: typeof reply === 'string' ? reply : JSON.stringify(reply) } }] });
      if (chatReply !== null) { const reply = chatReply; chatReply = null; return wrap(reply); }
      let user;
      try { user = JSON.parse(body.messages.at(-1).content); } catch { return wrap({ supported: true, answer: 'ok', citations: [] }); }
      const wanted = new Set(tokens(user.question));
      const cited = user.passages.filter(p => tokens(p.text).some(t => wanted.has(t)));
      return wrap({ supported: cited.length > 0, answer: cited.length ? `Mock answer based on ${cited.map(p => `[${p.id}]`).join(' ')}` : 'No support', citations: cited.map(p => p.id) });
    }
    send(404, { success: false, errors: [{ code: 7000, message: 'No route' }] });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  return {
    token, accountId: ACCOUNT, requests,
    baseUrl: `http://127.0.0.1:${server.address().port}/client/v4/accounts/${ACCOUNT}/ai/v1`,
    /** Requests whose path ends with `suffix`, for example calls('/embeddings'). */
    calls: suffix => requests.filter(r => r.path.endsWith(suffix)),
    /** Makes /embeddings wait until `release()` is called, so a test can observe the "embedding" stage. */
    holdEmbeddings() { let release; gate = { promise: new Promise(r => { release = r; }) }; return () => { gate = null; release(); }; },
    failEmbeddings(status, code = 9999, message = 'simulated provider failure') { embedFailure = status ? { status, code, message } : null; },
    failChat(status, code = 9999, message = 'simulated provider failure') { chatFailure = status ? { status, code, message } : null; },
    /** Makes the fake return vectors of another size (to prove the 384-dimension check). */
    setEmbedDim(n) { embedDim = n; },
    rejectJsonMode() { jsonModeSupported = false; },
    /** The next chat completion returns exactly this reply (object, or raw string). */
    nextChatReply(reply) { chatReply = reply; },
    close: () => new Promise(r => { server.closeAllConnections(); server.close(r); })
  };
}
