// The AI provider is MOCKED here. FAISS, chunking, HTTP routes and storage are real.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { chunkPages, extractPages } from '../../src/services/extraction.js';
import { search, answer } from '../../src/services/rag.js';
import { openai } from '../../src/services/openai.js';
import { createApp } from '../../src/app.js';

const chunks = [{ id: 'a', name: 'a.txt', page: 2, text: 'cats', vector: [1, 0] }, { id: 'b', name: 'b.txt', page: null, text: 'cars', vector: [0, 1] }];
const mock = reply => ({ configured: true, embedModel: 'mock', embed: async t => t.map(() => [1, 0]), chat: async () => JSON.stringify(reply) });

test('chunking keeps pages and size limit', () => {
  const out = chunkPages([{ page: 3, text: 'A sentence. '.repeat(100) }], 200, 40);
  assert.ok(out.length > 1 && out.every(c => c.page === 3 && c.text.length <= 200));
});
test('rejects empty and disguised files', async () => {
  await assert.rejects(extractPages('a.txt', Buffer.alloc(0)), /empty/);
  await assert.rejects(extractPages('a.pdf', Buffer.from('hello')), /real PDF/);
});
test('FAISS ranks and applies threshold', () => assert.deepEqual(search(chunks, [1, 0], 2, 0.5).map(c => c.id), ['a']));
test('citations come only from retrieved chunks', async () => {
  const r = await answer({ question: 'q', chunks, ai: mock({ supported: true, answer: 'x [1]', citations: [1, 9] }) });
  assert.deepEqual(r.sources.map(s => [s.chunk, s.page]), [['a', 2]]);
  const none = await answer({ question: 'q', chunks, ai: mock({ supported: true, answer: 'made up', citations: [9] }) });
  assert.equal(none.status, 'insufficient');
});
test('missing key is a clear error', () => assert.rejects(openai({}).embed(['x']), /Configuration required/));
test('API: upload, ask, delete', async () => {
  const server = createApp({ ai: mock({ supported: true, answer: 'ok [1]', citations: [1] }), dir: mkdtempSync(tmpdir() + '/qa-'), env: {} }).listen(0);
  const url = `http://127.0.0.1:${server.address().port}/api`;
  try {
    const body = new FormData(); body.append('file', new Blob(['Cats sleep a lot.']), 'cats.txt');
    const doc = await (await fetch(url + '/documents/upload', { method: 'POST', body })).json();
    await new Promise(r => setTimeout(r, 200));
    const ask = () => fetch(url + '/chat', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ question: 'Cats?' }) });
    assert.equal((await ask()).status, 200);
    assert.equal((await fetch(`${url}/documents/${doc.id}`, { method: 'DELETE' })).status, 204);
    assert.equal((await ask()).status, 409);
  } finally { server.close(); }
});
