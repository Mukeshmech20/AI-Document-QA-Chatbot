// A local fake of the OpenAI HTTP API (/v1/embeddings and /v1/chat/completions).
// The application's REAL OpenAI client talks to it over HTTP, so request building, auth headers,
// batching and response parsing are exercised. Nothing here contacts OpenAI.
import http from 'node:http';

const STOP = new Set('the and for are was were with that this from what when where which who how does did about into has have had its not but can will per'.split(' '));
export const tokens = text => (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter(w => w.length > 2 && !STOP.has(w));
const vocab = new Map(); // word -> dimension, so different words never collide

/** Deterministic bag-of-words "embedding": texts that share words get a high cosine similarity. */
export function embedText(text, dim = 2048) {
  const v = new Array(dim).fill(0);
  for (const t of tokens(text)) {
    if (!vocab.has(t)) { if (vocab.size >= dim) throw new Error('mock embedding vocabulary is full'); vocab.set(t, vocab.size); }
    v[vocab.get(t)] += 1;
  }
  return v;
}

export async function startMockOpenAI({ apiKey = 'test-key-not-a-real-key' } = {}) {
  const requests = [];
  let gate = null, embedFailure = null, chatReply = null;
  const server = http.createServer(async (req, res) => {
    let raw = ''; for await (const part of req) raw += part;
    const body = raw ? JSON.parse(raw) : {};
    requests.push({ path: req.url, authorization: req.headers.authorization, body });
    const send = (status, json) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(json)); };
    if (req.headers.authorization !== `Bearer ${apiKey}`) return send(401, { error: { message: 'Incorrect API key' } });
    if (req.url === '/v1/embeddings') {
      if (gate) await gate.promise;
      if (embedFailure) return send(embedFailure, { error: { message: 'simulated provider failure' } });
      return send(200, { data: body.input.map((t, index) => ({ index, embedding: embedText(t) })) });
    }
    if (req.url === '/v1/chat/completions') {
      if (chatReply) { const reply = chatReply; chatReply = null; return send(200, { choices: [{ message: { content: JSON.stringify(reply) } }] }); }
      const { question, passages } = JSON.parse(body.messages[1].content);
      const wanted = new Set(tokens(question));
      const cited = passages.filter(p => tokens(p.text).some(t => wanted.has(t)));
      const reply = { supported: cited.length > 0, answer: cited.length ? `Mock answer based on ${cited.map(p => `[${p.id}]`).join(' ')}` : 'No support', citations: cited.map(p => p.id) };
      return send(200, { choices: [{ message: { content: JSON.stringify(reply) } }] });
    }
    send(404, { error: { message: 'unknown route' } });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  return {
    apiKey, requests,
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    calls: path => requests.filter(r => r.path === path),
    /** Makes /embeddings wait until `release()` is called, so a test can observe the "embedding" stage. */
    holdEmbeddings() { let release; gate = { promise: new Promise(r => { release = r; }) }; return () => { gate = null; release(); }; },
    failEmbeddings(status) { embedFailure = status; },
    /** The next chat completion returns exactly this JSON (e.g. to simulate a model citing a passage that does not exist). */
    nextChatReply(reply) { chatReply = reply; },
    close: () => new Promise(r => { server.closeAllConnections(); server.close(r); })
  };
}
