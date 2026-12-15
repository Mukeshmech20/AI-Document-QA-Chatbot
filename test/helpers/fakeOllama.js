// A local FAKE of the Ollama HTTP API (/api/tags, /api/embed, /api/embeddings, /api/chat).
// The application's REAL Ollama client talks to it over HTTP. It is NOT a real language model:
// it exists to prove request building, fallbacks, error handling and response parsing, and it can imitate the
// messy replies that small local models produce ("styles"). It never proves that llama3.2 answers well; `npm run test:live` does that.
import http from 'node:http';
import { embedText, tokens } from './mockCloudflare.js';

const sentences = text => text.split(/(?<=[.!?])\s+|\n+/).map(s => s.trim()).filter(Boolean);

export async function startFakeOllama({ models = ['llama3.2:3b', 'nomic-embed-text:latest'] } = {}) {
  const requests = [];
  const state = { style: 'clean', batchEmbed: true, rejectFormat: false, chatDelay: 0, embedDim: 2048, nextChat: null };

  /** Plays the part of a model: answers from the passages that share words with the question. */
  function compose(user) {
    const wanted = new Set(tokens(user.question));
    const broad = /summar|main points|overview/i.test(user.question);
    const used = user.passages.filter(p => broad || tokens(p.text).some(t => wanted.has(t)));
    if (!used.length) return { supported: false, answer: '', citations: [] };
    const best = used.map(p => ({ p, line: sentences(p.text).sort((a, b) => tokens(b).filter(t => wanted.has(t)).length - tokens(a).filter(t => wanted.has(t)).length)[0] }));
    const answer = (broad ? best : best.slice(0, 2)).map(({ p, line }) => `${line} [${p.id}]`).join(' ');
    return { supported: true, answer, citations: used.map(p => p.id) };
  }
  const styled = reply => {
    switch (state.style) {
      case 'fenced': return 'Sure! Here is the JSON you asked for:\n```json\n' + JSON.stringify(reply, null, 2) + '\n```\nLet me know if you need anything else {really}.';
      case 'stringCitations': return JSON.stringify({ ...reply, supported: String(reply.supported), citations: reply.citations.map(c => `[${c}]`) });
      case 'noSupported': { const { supported, ...rest } = reply; return JSON.stringify(supported ? rest : { ...rest, answer: '' }); }
      case 'noCitations': return JSON.stringify({ supported: reply.supported, answer: reply.answer.replace(/\s*\[\d+\]/g, ''), citations: [] });
      case 'plain': return reply.supported ? reply.answer : '';
      case 'garbage': return '{"answer": "unfinished';
      case 'empty': return '';
      default: return JSON.stringify(reply);
    }
  };

  const server = http.createServer(async (req, res) => {
    let raw = ''; for await (const part of req) raw += part;
    const body = raw ? JSON.parse(raw) : {};
    requests.push({ method: req.method, path: req.url, body });
    const send = (status, json) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(json)); };
    const known = m => models.some(x => x === m || x === `${m}:latest`);
    if (req.url === '/api/tags') return send(200, { models: models.map(name => ({ name })) });
    if (req.url === '/api/embed') {
      if (!state.batchEmbed) return send(404, { error: '404 page not found' });
      if (!known(body.model)) return send(404, { error: `model "${body.model}" not found, try pulling it first` });
      return send(200, { model: body.model, embeddings: body.input.map(t => embedText(t, state.embedDim)) });
    }
    if (req.url === '/api/embeddings') {
      if (!known(body.model)) return send(404, { error: `model "${body.model}" not found, try pulling it first` });
      return send(200, { embedding: embedText(body.prompt, state.embedDim) });
    }
    if (req.url === '/api/chat') {
      if (state.chatDelay) await new Promise(r => setTimeout(r, state.chatDelay));
      if (!known(body.model)) return send(404, { error: `model "${body.model}" not found, try pulling it first` });
      if (state.rejectFormat && body.format && typeof body.format === 'object') return send(400, { error: 'invalid format: expected "json"' });
      if (state.nextChat) { const content = state.nextChat; state.nextChat = null; return send(200, { message: { role: 'assistant', content } }); }
      let user;
      try { user = JSON.parse(body.messages.at(-1).content); } catch { return send(200, { message: { role: 'assistant', content: '{"supported":true,"answer":"ok","citations":[]}' } }); }
      return send(200, { message: { role: 'assistant', content: styled(compose(user)) } });
    }
    send(404, { error: 'unknown route' });
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  return {
    state, requests, baseUrl: `http://127.0.0.1:${server.address().port}`,
    calls: path => requests.filter(r => r.path === path),
    close: () => new Promise(r => { server.closeAllConnections(); server.close(r); })
  };
}
