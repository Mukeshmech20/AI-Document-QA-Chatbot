import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createApp } from '../../src/app.js';
import { sessionFetch } from '../helpers/session.js';

test('SQLite and FAISS survive restart; deletion removes the index; bad origin blocked', async () => {
  const dir = mkdtempSync(tmpdir() + '/qa-');
  const ai = { embedModel: 'mock', embed: async t => t.map(() => [1, 0]), chat: async () => '{"supported":true,"answer":"ok","citations":[1,2]}' };
  const fetch = sessionFetch();
  const start = () => { const app = createApp({ ai, dir, env: {} }); const s = app.listen(0); return { url: `http://127.0.0.1:${s.address().port}/api`, stop: () => { s.close(); s.closeAllConnections(); app.close(); } }; };
  let a = start();
  for (const name of ['one.txt', 'two.txt']) {
    const body = new FormData(); body.append('file', new Blob([name], { type: 'text/plain' }), name);
    await fetch(a.url + '/documents/upload', { method: 'POST', body });
  }
  await new Promise(r => setTimeout(r, 200));
  a.stop(); a = start();
  const post = (headers = {}) => fetch(a.url + '/chat', { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: '{"question":"q"}' });
  assert.equal((await post({ Origin: 'http://evil.example' })).status, 403);
  const { chatId } = await (await post()).json();
  const chat = await (await fetch(`${a.url}/chat/${chatId}`)).json();
  assert.equal(new Set(chat.messages[1].sources.map(s => s.document)).size, 2);
  const folder = `${dir}/sessions/${fetch.cookie().split('=')[1].split('.')[0]}`;
  assert.ok(existsSync(folder + '/faiss.index'));
  for (const d of await (await fetch(a.url + '/documents')).json()) await fetch(`${a.url}/documents/${d.id}`, { method: 'DELETE' });
  assert.ok(!existsSync(folder + '/faiss.index'));
  a.stop();
});
