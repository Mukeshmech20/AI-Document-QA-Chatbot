// Hosted-mode behaviour: production routing, health check, quota errors in the full flow, limits, and index compatibility.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { startStack } from '../helpers/stack.js';
import { makePdf, makeTxt } from '../helpers/documents.js';
import { withDailyBudget } from '../../src/services/budget.js';

const root = url => url.replace(/\/api$/, '');
const get = (url, accept = 'text/html') => fetch(url, { headers: { Accept: accept } });

test('health check answers without calling the AI provider; /api/health reports the provider without secrets', async t => {
  const stack = await startStack({ env: { ALLOW_REMOTE_ACCESS: 'true' } }); t.after(() => stack.stop());
  const res = await get(root(stack.url) + '/healthz', 'application/json');
  assert.deepEqual([res.status, await res.json()], [200, { status: 'ok' }]);
  const h = (await stack.get('/health')).body;
  assert.deepEqual([h.provider, h.chatModel, h.embeddingModel, h.hosted, h.canTest], ['cloudflare', '@cf/ibm-granite/granite-4.0-h-micro', '@cf/baai/bge-small-en-v1.5', true, false]);
  assert.equal(stack.mock.requests.length, 0);
});

test('production routing: the built frontend is served, unknown pages fall back to index.html, unknown API routes are JSON 404', async t => {
  const dist = new URL('../../dist/', import.meta.url).pathname, built = existsSync(dist + 'index.html');
  if (!built) { mkdirSync(dist, { recursive: true }); writeFileSync(dist + 'index.html', '<!doctype html><title>stub</title><div id="root"></div>'); }
  t.after(() => { if (!built) rmSync(dist, { recursive: true, force: true }); });
  const stack = await startStack(); t.after(() => stack.stop());
  for (const path of ['/', '/some/client/route', '/documents']) {
    const res = await get(root(stack.url) + path);
    assert.equal(res.status, 200, path);
    assert.match(res.headers.get('content-type'), /text\/html/);
    assert.match(await res.text(), /<div id="root">/);
    assert.equal(res.headers.get('cache-control'), 'no-cache');
  }
  const api = await get(root(stack.url) + '/api/nothing', 'application/json');
  assert.equal(api.status, 404);
  assert.equal((await api.json()).error, 'Not found.');
  // a missing static file is not answered with the app shell for non-HTML requests
  assert.equal((await get(root(stack.url) + '/missing.js', 'application/javascript')).status, 404);
  // path traversal cannot escape the build folder
  const raw = await fetch(root(stack.url) + '/..%2f..%2fpackage.json', { headers: { Accept: 'application/json' } });
  assert.ok(!(await raw.text()).includes('"name": "ai-document-qa-chatbot"'));
});

test('an exhausted free quota during a question is reported clearly and processing stops (nothing is retried)', async t => {
  const stack = await startStack(); t.after(() => stack.stop());
  const up = await stack.upload('a.txt', makeTxt('Tea is served at noon.'), 'text/plain');
  await stack.settle(up.body.id);
  stack.mock.failChat(429, 3036, 'You have used up your daily free allocation of 10,000 neurons.');
  const before = stack.mock.calls('/chat/completions').length;
  const res = await stack.ask('When is tea served?');
  assert.equal(res.httpStatus, 429);
  assert.match(res.error, /daily allocation is used up.*Nothing was charged/);
  assert.equal(stack.mock.calls('/chat/completions').length - before, 1);
  assert.deepEqual((await stack.get('/chat/history')).body, []); // nothing half-saved

  stack.mock.failChat(null);
  stack.mock.failEmbeddings(429, 3036, 'daily free allocation');
  const embedsBefore = stack.mock.calls('/embeddings').length;
  const up2 = await stack.upload('b.txt', makeTxt('Coffee is served at two.'), 'text/plain');
  const failed = await stack.settle(up2.body.id);
  assert.deepEqual([failed.status, failed.failedStage], ['failed', 'embedding']);
  assert.match(failed.error, /daily allocation is used up/);
  assert.equal(stack.mock.calls('/embeddings').length - embedsBefore, 1); // exactly one attempt for b.txt: no retry loop
});

test('the application-level daily ceiling stops requests before they reach Cloudflare', async t => {
  const stack = await startStack({ wrap: ai => withDailyBudget(ai, { chatLimit: 1, embedLimit: 100 }) }); t.after(() => stack.stop());
  const up = await stack.upload('a.txt', makeTxt('Tea is served at noon.'), 'text/plain');
  await stack.settle(up.body.id);
  assert.equal((await stack.ask('When is tea served?')).status, 'answered');
  const second = await stack.ask('When is tea served?');
  assert.equal(second.httpStatus, 429);
  assert.match(second.error, /daily free-usage limit/);
  assert.equal(stack.mock.calls('/chat/completions').length, 1);
});

test('documents beyond the passage and page limits are refused before any embedding request', async t => {
  const stack = await startStack({ env: { MAX_CHUNKS_PER_DOC: '3', CHUNK_SIZE: '100', CHUNK_OVERLAP: '10', MAX_PDF_PAGES: '2', MAX_DOC_CHARS: '5000' } }); t.after(() => stack.stop());
  const long = await stack.upload('long.txt', makeTxt('A sentence about tea. '.repeat(60)), 'text/plain');
  const a = await stack.settle(long.body.id);
  assert.equal(a.status, 'failed'); assert.match(a.error, /splits into \d+ passages. The limit is 3/);
  const pdf = await stack.upload('three.pdf', makePdf([['one'], ['two'], ['three']]), 'application/pdf');
  const b = await stack.settle(pdf.body.id);
  assert.equal(b.status, 'failed'); assert.match(b.error, /3 pages. The limit is 2/);
  const huge = await stack.upload('huge.txt', makeTxt('x'.repeat(6000)), 'text/plain');
  const c = await stack.settle(huge.body.id);
  assert.match(c.error, /more than 5,000 characters/);
  assert.equal(stack.mock.calls('/embeddings').length, 0);
});

test('an index built with another vector size is detected and rebuilt, and mixed-model chunks are never searched together', async t => {
  const stack = await startStack({ env: { CHUNK_SIZE: '200', CHUNK_OVERLAP: '20' } }); t.after(() => stack.stop());
  const up = await stack.upload('a.txt', makeTxt('Tea is served at noon.'), 'text/plain');
  await stack.settle(up.body.id);
  const folder = stack.sessionDir();
  const meta = JSON.parse(readFileSync(folder + '/faiss.meta.json', 'utf8'));
  assert.deepEqual([meta.model, meta.dimension], ['cloudflare:@cf/baai/bge-small-en-v1.5', 384]);
  stack.stopApp();
  writeFileSync(folder + '/faiss.meta.json', JSON.stringify({ ...meta, dimension: 768 })); // an index from a different model size
  await stack.start();
  assert.equal((await stack.ask('When is tea served?')).status, 'answered');
  assert.equal(JSON.parse(readFileSync(folder + '/faiss.meta.json', 'utf8')).dimension, 384);
  // A chunk with the right model name but the wrong size is excluded and its document is flagged for re-indexing
  stack.stopApp();
  const { DatabaseSync } = await import('node:sqlite');
  const sql = new DatabaseSync(folder + '/app.db');
  const row = sql.prepare('SELECT id, data FROM chunks').get();
  sql.prepare('UPDATE chunks SET data = ? WHERE id = ?').run(JSON.stringify({ ...JSON.parse(row.data), vector: [1, 2, 3] }), row.id);
  sql.close();
  await stack.start();
  const [doc] = await stack.docs();
  assert.equal(doc.needsReindex, true);
  assert.equal((await stack.ask('When is tea served?')).httpStatus, 409);
  assert.equal((await stack.post(`/documents/${doc.id}/reindex`, {})).status, 202);
  assert.equal((await stack.settle(doc.id, d => d.status === 'ready' && !d.needsReindex)).status, 'ready');
  assert.equal((await stack.ask('When is tea served?')).status, 'answered');
});

test('questions about content that is not in the document are answered as "not found", with no invented sources', async t => {
  const stack = await startStack(); t.after(() => stack.stop());
  const up = await stack.upload('a.txt', makeTxt('Tea is served at noon in the garden.'), 'text/plain');
  await stack.settle(up.body.id);
  const absent = await stack.ask('What is the capital of Australia?');
  assert.equal(absent.status, 'insufficient');
  assert.equal(absent.content, 'The selected documents do not contain enough information to answer this.');
  assert.deepEqual(absent.sources, []);
});
