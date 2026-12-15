// Processing status: the stages reported by the API must reflect what the backend is really doing.
// The fake Cloudflare server can HOLD an embeddings response, so a test can look at the API while the
// backend is genuinely waiting on the embedding step. The Cloudflare service is mocked; nothing calls Cloudflare.
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { existsSync } from 'node:fs';
import { startStack } from '../helpers/stack.js';
import { makePdf, makeTxt } from '../helpers/documents.js';

const countChunks = dir => {
  const sql = new DatabaseSync(`${dir}/app.db`, { readOnly: true });
  try { return sql.prepare('SELECT COUNT(*) AS n FROM chunks').get().n; } finally { sql.close(); }
};

test('stages are reported live: extracting → chunking → embedding (held) → indexing → completed', async t => {
  const stack = await startStack(); t.after(() => stack.stop());
  const release = stack.mock.holdEmbeddings();
  const res = await stack.upload('slow.txt', makeTxt('Tea is served at noon.'), 'text/plain');
  assert.equal(res.status, 202);
  assert.equal(res.body.status, 'processing');

  // While the provider call is held, the backend is really in the embedding stage.
  const waiting = await stack.settle(res.body.id, d => d.stage === 'embedding');
  assert.equal(waiting.status, 'processing');
  assert.deepEqual(waiting.history.map(h => h.stage), ['extracting', 'chunking', 'embedding']);
  assert.equal(waiting.chunkCount, undefined);
  assert.equal(stack.mock.calls('/embeddings').length, 1); // the request is in flight
  assert.equal((await stack.ask('tea')).httpStatus, 409); // nothing is searchable before it is indexed
  assert.equal(countChunks(stack.sessionDir()), 0);

  release();
  const done = await stack.settle(res.body.id);
  assert.deepEqual([done.status, done.stage], ['ready', 'completed']);
  assert.deepEqual(done.history.map(h => h.stage), ['extracting', 'chunking', 'embedding', 'indexing', 'completed']);
  const times = done.history.map(h => Date.parse(h.at));
  assert.ok(times.every((x, i) => i === 0 || x >= times[i - 1]), 'timestamps never go backwards');
  assert.equal(done.chunkCount, 1);
  assert.equal(countChunks(stack.sessionDir()), 1);
  assert.equal((await stack.ask('When is tea served?')).status, 'answered');
});

test('a provider failure marks the document Failed at the embedding stage and stores nothing', async t => {
  const stack = await startStack(); t.after(() => stack.stop());
  stack.mock.failEmbeddings(500);
  const { body } = await stack.upload('doc.pdf', makePdf([['Zephyr deadline is March 14.']]), 'application/pdf');
  const failed = await stack.settle(body.id);
  assert.deepEqual([failed.status, failed.stage, failed.failedStage], ['failed', 'failed', 'embedding']);
  assert.equal(failed.error, 'Cloudflare Workers AI request failed (HTTP 500, code 9999).');
  assert.deepEqual(failed.history.map(h => h.stage), ['extracting', 'chunking', 'embedding', 'failed']);
  assert.equal(countChunks(stack.sessionDir()), 0);
  assert.equal(existsSync(`${stack.sessionDir()}/faiss.index`), false);
  assert.equal((await stack.ask('Zephyr')).httpStatus, 409);

  // Once the provider recovers, the same file can be uploaded again and completes.
  stack.mock.failEmbeddings(null);
  const again = await stack.upload('doc.pdf', makePdf([['Zephyr deadline is March 14.']]), 'application/pdf');
  assert.equal(again.status, 202);
  const ok = await stack.settle(again.body.id);
  assert.deepEqual([ok.status, ok.stage], ['ready', 'completed']);
});

test('a missing Cloudflare API token fails at the embedding stage with a clear message', async t => {
  const stack = await startStack({ env: { CLOUDFLARE_API_TOKEN: '' } }); t.after(() => stack.stop());
  const { body } = await stack.upload('a.txt', makeTxt('Some text.'), 'text/plain');
  const failed = await stack.settle(body.id);
  assert.deepEqual([failed.status, failed.failedStage], ['failed', 'embedding']);
  assert.match(failed.error, /Configuration required: set CLOUDFLARE_API_TOKEN/);
  assert.equal(stack.mock.requests.length, 0);
});

test('a rejected Cloudflare token (HTTP 401) is reported without leaking the token', async t => {
  const stack = await startStack({ env: { CLOUDFLARE_API_TOKEN: 'cf-wrong-token-for-test' } }); t.after(() => stack.stop());
  const { body } = await stack.upload('a.txt', makeTxt('Some text.'), 'text/plain');
  const failed = await stack.settle(body.id);
  assert.equal(failed.failedStage, 'embedding');
  assert.equal(failed.error, 'Cloudflare rejected the API token (HTTP 401). Check CLOUDFLARE_API_TOKEN on the server.');
  assert.ok(!JSON.stringify(await stack.docs()).includes('cf-wrong-token-for-test'));
});

test('a document still processing when the server stops is Failed (not stuck) after restart', async t => {
  const stack = await startStack(); t.after(() => stack.stop());
  const release = stack.mock.holdEmbeddings();
  const { body } = await stack.upload('slow.txt', makeTxt('Tea is served at noon.'), 'text/plain');
  await stack.settle(body.id, d => d.stage === 'embedding');
  stack.stopApp(); // simulates a crash: the background job never finishes
  await stack.start();
  const [doc] = await stack.docs();
  assert.deepEqual([doc.id, doc.status, doc.stage], [body.id, 'failed', 'failed']);
  assert.match(doc.error, /Interrupted/);
  release(); // lets the old, abandoned job end; it must not resurrect anything
  await new Promise(r => setTimeout(r, 150));
  assert.equal((await stack.docs())[0].status, 'failed');
  assert.equal(countChunks(stack.sessionDir()), 0);
});

test('deleting a document while it is being processed leaves no chunks or vectors behind', async t => {
  const stack = await startStack(); t.after(() => stack.stop());
  const release = stack.mock.holdEmbeddings();
  const { body } = await stack.upload('slow.txt', makeTxt('Tea is served at noon.'), 'text/plain');
  await stack.settle(body.id, d => d.stage === 'embedding');
  assert.equal((await stack.del('/documents/' + body.id)).status, 204);
  release();
  await new Promise(r => setTimeout(r, 150));
  assert.deepEqual(await stack.docs(), []);
  assert.equal(countChunks(stack.sessionDir()), 0);
  assert.equal(existsSync(`${stack.sessionDir()}/faiss.index`), false);
});

test('a storage failure during indexing marks the document Failed at the indexing stage and leaves no chunks', async t => {
  const stack = await startStack(); t.after(() => stack.stop());
  // A trigger makes SQLite reject chunk rows, like a full disk would. The failure is real; only its cause is simulated.
  await stack.get('/session'); // creates this visitor's private store
  const sabotage = new DatabaseSync(`${stack.sessionDir()}/app.db`);
  sabotage.exec("CREATE TRIGGER reject_chunks BEFORE INSERT ON chunks BEGIN SELECT RAISE(ABORT, 'simulated storage failure'); END");
  sabotage.close();

  const { body } = await stack.upload('a.txt', makeTxt('Tea is served at noon.'), 'text/plain');
  const failed = await stack.settle(body.id);
  assert.deepEqual([failed.status, failed.stage, failed.failedStage], ['failed', 'failed', 'indexing']);
  assert.equal(failed.error, 'Processing failed.'); // internal details are not shown to the client
  assert.deepEqual(failed.history.map(h => h.stage), ['extracting', 'chunking', 'embedding', 'indexing', 'failed']); // "completed" never happened
  assert.equal(failed.chunkCount, undefined);
  assert.equal(countChunks(stack.sessionDir()), 0);
  const sql = new DatabaseSync(`${stack.sessionDir()}/app.db`, { readOnly: true });
  try { assert.equal(JSON.parse(sql.prepare('SELECT data FROM documents').get().data).status, 'failed'); } finally { sql.close(); }
  assert.equal((await stack.ask('tea')).httpStatus, 409);
});
