// Starts the REAL Express app (SQLite + FAISS in a temp dir) wired to the fake OpenAI server.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import { createApp } from '../../src/app.js';
import { openai } from '../../src/services/openai.js';
import { startMockOpenAI } from './mockOpenAI.js';

export async function startStack({ env = {}, dir = mkdtempSync(`${tmpdir()}/qa-`), mock, createAi } = {}) {
  // `createAi(env)` swaps the provider client (e.g. the Ollama client); by default the OpenAI client talks to the fake OpenAI server.
  const ownsMock = !mock && !createAi;
  if (!createAi) mock ??= await startMockOpenAI();
  const fullEnv = createAi ? { ...env } : { OPENAI_API_KEY: mock.apiKey, OPENAI_BASE_URL: mock.baseUrl, ...env };
  const stack = { dir, mock, env: fullEnv };

  async function start() {
    const app = createApp({ ai: createAi ? createAi(fullEnv) : openai(fullEnv), dir, env: fullEnv });
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    Object.assign(stack, { app, server, url: `http://127.0.0.1:${server.address().port}/api` });
  }
  const json = async res => ({ status: res.status, body: res.status === 204 ? null : await res.json() });
  Object.assign(stack, {
    start,
    stopApp() { stack.server.close(); stack.server.closeAllConnections(); stack.app.close(); },
    async restart() { stack.stopApp(); await start(); },
    async stop() { stack.stopApp(); if (ownsMock) await mock.close(); rmSync(dir, { recursive: true, force: true }); },
    get: async path => json(await fetch(stack.url + path)),
    post: async (path, data) => json(await fetch(stack.url + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) })),
    del: async path => json(await fetch(stack.url + path, { method: 'DELETE' })),
    /** Uploads a file through POST /api/documents/upload exactly like the browser form does. */
    upload: async (name, data, type) => {
      const body = new FormData();
      body.append('file', new Blob([data], type ? { type } : {}), name);
      return json(await fetch(stack.url + '/documents/upload', { method: 'POST', body }));
    },
    docs: async () => (await stack.get('/documents')).body,
    /** Polls the API until the document leaves "processing" (or `until(doc)` is true). */
    async settle(id, until = d => d.status !== 'processing') {
      for (let i = 0; i < 400; i++) {
        const doc = (await stack.docs()).find(d => d.id === id);
        if (doc && until(doc)) return doc;
        await new Promise(r => setTimeout(r, 25));
      }
      throw new Error('Timed out waiting for document ' + id);
    },
    /** Asks a question and returns the stored assistant message (answer, status, sources). */
    async ask(question, documentIds = []) {
      const res = await stack.post('/chat', { question, documentIds });
      if (res.status !== 200) return { httpStatus: res.status, error: res.body.error };
      return { httpStatus: 200, chatId: res.body.chatId, ...(await stack.get('/chat/' + res.body.chatId)).body.messages.at(-1) };
    }
  });
  await start();
  return stack;
}
