// Starts the REAL Express app (per-session SQLite + FAISS in a temp dir) wired to the fake Cloudflare Workers AI server
// (or another provider client through `createAi`). Every "client" is one browser: it keeps its own session cookie.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import { createApp } from '../../src/app.js';
import { cloudflare } from '../../src/services/cloudflare.js';
import { startMockCloudflare } from './mockCloudflare.js';
import { sessionFetch } from './session.js';

export async function startStack({ env = {}, dir = mkdtempSync(`${tmpdir()}/qa-`), mock, createAi, wrap } = {}) {
  // `createAi(env)` swaps the provider client (e.g. the Ollama client); by default the Cloudflare client talks to the fake server.
  const ownsMock = !mock && !createAi;
  if (!createAi) mock ??= await startMockCloudflare();
  const fullEnv = createAi ? { ...env } : { AI_PROVIDER: 'cloudflare', CLOUDFLARE_ACCOUNT_ID: mock.accountId, CLOUDFLARE_API_TOKEN: mock.token, CLOUDFLARE_API_BASE_URL: mock.baseUrl, ...env };
  const stack = { dir, mock, env: fullEnv };

  async function start() {
    const ai = createAi ? createAi(fullEnv) : cloudflare(fullEnv);
    const app = createApp({ ai: wrap ? wrap(ai) : ai, dir, env: fullEnv });
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    Object.assign(stack, { app, server, ai, url: `http://127.0.0.1:${server.address().port}/api` });
  }
  const json = async res => ({ status: res.status, body: res.status === 204 ? null : await res.json() });

  /** One browser (its own cookie jar). `stack.get/post/...` use the default browser; `stack.browser()` makes another visitor. */
  const browser = () => {
    const f = sessionFetch();
    const b = {
      fetch: f,
      get: async (path, headers) => json(await f(stack.url + path, { headers })),
      post: async (path, data, headers) => json(await f(stack.url + path, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(data) })),
      patch: async (path, data) => json(await f(stack.url + path, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) })),
      del: async path => json(await f(stack.url + path, { method: 'DELETE' })),
      /** Uploads a file through POST /api/documents/upload exactly like the browser form does. */
      upload: async (name, data, type) => {
        const body = new FormData();
        body.append('file', new Blob([data], type ? { type } : {}), name);
        return json(await f(stack.url + '/documents/upload', { method: 'POST', body }));
      },
      docs: async () => (await b.get('/documents')).body,
      /** Polls the API until the document leaves "processing" (or `until(doc)` is true). */
      async settle(id, until = d => d.status !== 'processing') {
        for (let i = 0; i < 400; i++) {
          const doc = (await b.docs()).find(d => d.id === id);
          if (doc && until(doc)) return doc;
          await new Promise(r => setTimeout(r, 25));
        }
        throw new Error('Timed out waiting for document ' + id);
      },
      /** Asks a question and returns the stored assistant message (answer, status, sources). */
      async ask(question, documentIds = []) {
        const res = await b.post('/chat', { question, documentIds });
        if (res.status !== 200) return { httpStatus: res.status, error: res.body.error };
        return { httpStatus: 200, chatId: res.body.chatId, ...(await b.get('/chat/' + res.body.chatId)).body.messages.at(-1) };
      }
    };
    return b;
  };
  const main = browser();
  Object.assign(stack, main, {
    start, browser,
    stopApp() { stack.server.close(); stack.server.closeAllConnections(); stack.app.close(); },
    async restart() { stack.stopApp(); await start(); },
    async stop() { stack.stopApp(); if (ownsMock) await mock.close(); rmSync(dir, { recursive: true, force: true }); },
    /** Folder of the default browser's session (where its SQLite and FAISS files live). */
    sessionDir() {
      const id = main.fetch.cookie().split('=')[1]?.split('.')[0];
      return `${dir}/sessions/${id}`;
    }
  });
  await start();
  return stack;
}
