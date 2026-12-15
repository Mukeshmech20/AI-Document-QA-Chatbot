import { fail } from '../errors.js';

/** Small OpenAI-compatible client (embeddings + JSON-mode chat). The API key is read from the server environment only. */
export function openai(env = process.env) {
  const embedModel = env.EMBEDDING_MODEL || 'text-embedding-3-small';
  const chatModel = env.CHAT_MODEL || 'gpt-4o-mini';
  async function call(path, body, tries = 3) {
    if (!env.OPENAI_API_KEY) throw fail(503, 'Configuration required: set OPENAI_API_KEY in .env and restart.');
    const res = await fetch((env.OPENAI_BASE_URL || 'https://api.openai.com/v1') + path, {
      method: 'POST', signal: AbortSignal.timeout(60000),
      headers: { Authorization: `Bearer ${env.OPENAI_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    }).catch(() => { throw fail(502, 'Could not reach the AI provider.'); });
    if (res.status === 429 && tries > 1) {
      await new Promise(r => setTimeout(r, 2000 * (4 - tries)));
      return call(path, body, tries - 1);
    }
    if (!res.ok) throw fail(502, `AI provider request failed (HTTP ${res.status}).`);
    return res.json();
  }
  return {
    provider: 'openai', embedModel, chatModel, configured: Boolean(env.OPENAI_API_KEY),
    /** No network call: only reports whether a key is configured. Use check() to verify it. */
    async status() { return { reachable: null, message: env.OPENAI_API_KEY ? 'API key is set. Use "Test connection" to verify it.' : 'Add OPENAI_API_KEY to the server .env and restart.' }; },
    async check() { await this.embed(['ping']); },
    async embed(texts) {
      const out = [];
      for (let i = 0; i < texts.length; i += 64) {
        const r = await call('/embeddings', { model: embedModel, input: texts.slice(i, i + 64) });
        out.push(...r.data.map(d => d.embedding));
      }
      return out;
    },
    async chat(messages) {
      const r = await call('/chat/completions', { model: chatModel, messages, response_format: { type: 'json_object' } });
      return r.choices[0].message.content;
    }
  };
}
