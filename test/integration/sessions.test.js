// Session isolation and temporary-storage behaviour (what a public Render Free demo depends on).
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, rmSync, utimesSync } from 'node:fs';
import { startStack } from '../helpers/stack.js';
import { makeTxt } from '../helpers/documents.js';

const uploadReady = async (b, name, text) => {
  const res = await b.upload(name, makeTxt(text), 'text/plain');
  assert.equal(res.status, 202, JSON.stringify(res.body));
  return b.settle(res.body.id);
};
const sid = b => b.fetch.cookie().split('=')[1].split('.')[0];

test('two visitors never see, search, change or delete each other\'s documents and chats', async t => {
  const stack = await startStack(); t.after(() => stack.stop());
  const alice = stack.browser(), bob = stack.browser();
  const secret = await uploadReady(alice, 'alice-secret.txt', 'Alice stores the vault code zebra-9921 in the blue drawer.');
  const chat = await alice.ask('Where is the vault code?');
  assert.equal(chat.status, 'answered');

  assert.deepEqual(await bob.docs(), []);
  assert.deepEqual((await bob.get('/chat/history')).body, []);
  assert.equal((await bob.get('/chat/' + chat.chatId)).status, 404);
  assert.equal((await bob.del('/documents/' + secret.id)).status, 404);
  assert.equal((await bob.del('/chat/' + chat.chatId)).status, 404);
  assert.equal((await bob.post(`/documents/${secret.id}/reindex`, {})).status, 404);
  const asked = await bob.ask('Where is the vault code?', [secret.id]);
  assert.equal(asked.httpStatus, 409); // nothing of Alice's is in Bob's scope
  assert.ok(!JSON.stringify(asked).includes('zebra-9921'));

  // Bob's own upload does not leak into Alice's results either
  await uploadReady(bob, 'bob.txt', 'Bob keeps tea in the green jar.');
  assert.deepEqual((await alice.docs()).map(d => d.name), ['alice-secret.txt']);
  assert.deepEqual((await bob.docs()).map(d => d.name), ['bob.txt']);
  const bobsAnswer = await bob.ask('Where is the vault code?');
  assert.equal(bobsAnswer.status, 'insufficient');
  assert.ok(!JSON.stringify(bobsAnswer).includes('zebra-9921'));
  assert.notEqual(sid(alice), sid(bob));
});

test('settings are per visitor, too', async t => {
  const stack = await startStack(); t.after(() => stack.stop());
  const a = stack.browser(), b = stack.browser();
  assert.equal((await a.patch('/settings', { topK: 2, minScore: 0.5 })).status, 200);
  assert.equal((await a.get('/settings')).body.topK, 2);
  assert.equal((await b.get('/settings')).body.topK, 5);
});

test('forged, unsigned, traversal and foreign-secret cookies are all treated as a new visitor', async t => {
  const stack = await startStack(); t.after(() => stack.stop());
  const alice = stack.browser();
  await uploadReady(alice, 'a.txt', 'Private text about tea.');
  const realId = sid(alice);
  const attempts = [
    realId,                                  // id without a signature
    `${realId}.AAAA`,                        // wrong signature
    `${realId}.${'A'.repeat(43)}`,           // right length, wrong signature
    '../../etc/passwd.x',                    // traversal
    `..%2F..%2F${realId}.x`,
    `${'0'.repeat(48)}.${'A'.repeat(43)}`    // well-formed id nobody was issued
  ];
  for (const value of attempts) {
    const mallory = stack.browser();
    mallory.fetch.setCookie(`docqa_sid=${value}`);
    const res = await mallory.get('/documents');
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, [], `cookie ${value} must not expose Alice's data`);
    assert.notEqual(sid(mallory), realId); // the server issued a brand-new cookie
    if (value !== realId) assert.ok(!existsSync(`${stack.dir}/sessions/${value}`));
  }
  // Nothing was written outside the sessions folder, and every folder name is a 48-character hex id
  assert.ok(readdirSync(`${stack.dir}/sessions`).every(n => /^[a-f0-9]{48}$/.test(n)));
  assert.ok(!existsSync(`${stack.dir}/../etc`));
});

test('the session cookie is HttpOnly, SameSite and Secure behind HTTPS', async t => {
  const stack = await startStack({ env: { TRUST_PROXY: '1', ALLOW_REMOTE_ACCESS: 'true' } }); t.after(() => stack.stop());
  const plain = await fetch(stack.url + '/session');
  assert.match(plain.headers.get('set-cookie'), /docqa_sid=[a-f0-9]{48}\.[\w-]+; Path=\/; HttpOnly; SameSite=Lax; Max-Age=\d+$/);
  const https = await fetch(stack.url + '/session', { headers: { 'X-Forwarded-Proto': 'https' } });
  assert.match(https.headers.get('set-cookie'), /; Secure$/);
  assert.match(https.headers.get('strict-transport-security'), /max-age=/);
});

test('GET /session reports temporary storage, limits, and whether the previous session was lost', async t => {
  const stack = await startStack({ env: { MAX_DOCS_PER_SESSION: '3', MAX_FILE_MB: '2' } }); t.after(() => stack.stop());
  const a = stack.browser();
  const first = (await a.get('/session')).body;
  assert.deepEqual([first.ephemeral, first.lost, first.limits], [true, false, { maxDocuments: 3, maxFileMB: 2 }]);
  await uploadReady(a, 'x.txt', 'Some text.');

  // Simulate the ephemeral disk being wiped (a Render restart/redeploy): same signed cookie, data gone
  rmSync(`${stack.dir}/sessions`, { recursive: true, force: true });
  stack.stopApp(); await stack.start();
  const after = await a.get('/session');
  assert.equal(after.body.lost, true);
  assert.deepEqual(await a.docs(), []); // empty but fully working
  assert.equal((await a.ask('anything')).httpStatus, 409);
  const again = await uploadReady(a, 'y.txt', 'Fresh text after the restart.');
  assert.equal(again.status, 'ready');
  assert.equal((await a.get('/session')).body.lost, false);
});

test('a cookie signed by a previous server secret is reported as lost and replaced', async t => {
  const stack = await startStack({ env: { SESSION_SECRET: 'first-secret-value-123456' } }); t.after(() => stack.stop());
  const a = stack.browser();
  await a.get('/session');
  stack.stopApp();
  stack.env.SESSION_SECRET = 'second-secret-value-654321';
  await stack.start();
  const res = await a.get('/session');
  assert.equal(res.body.lost, true);
  assert.equal((await a.get('/session')).body.lost, false);
});

test('missing or corrupt per-session files after a restart are repaired, not fatal', async t => {
  const stack = await startStack(); t.after(() => stack.stop());
  const a = stack.browser();
  await uploadReady(a, 'x.txt', 'Tea is served at noon.');
  const folder = `${stack.dir}/sessions/${sid(a)}`;
  stack.stopApp();
  rmSync(`${folder}/faiss.index`); rmSync(`${folder}/faiss.meta.json`);   // index lost, database kept
  await stack.start();
  assert.equal((await a.ask('When is tea served?')).status, 'answered'); // rebuilt from SQLite
  stack.stopApp();
  const { writeFileSync } = await import('node:fs');
  writeFileSync(`${folder}/app.db`, 'this is not a database');           // database destroyed
  await stack.start();
  assert.deepEqual(await a.docs(), []);                                  // reset to an empty, working session
  assert.equal((await uploadReady(a, 'y.txt', 'Back in business.')).status, 'ready');
});

test('DELETE /session wipes the visitor\'s files and starts them fresh', async t => {
  const stack = await startStack(); t.after(() => stack.stop());
  const a = stack.browser();
  await uploadReady(a, 'x.txt', 'Tea is served at noon.');
  const folder = `${stack.dir}/sessions/${sid(a)}`;
  assert.ok(existsSync(folder));
  assert.equal((await a.del('/session')).status, 204);
  assert.ok(!existsSync(folder));
  assert.deepEqual(await a.docs(), []);
  assert.ok(existsSync(`${stack.dir}/sessions/${sid(a)}`));
});

test('expired sessions are deleted by the sweeper, active ones are kept', async t => {
  const stack = await startStack({ env: { SESSION_TTL_HOURS: '1' } }); t.after(() => stack.stop());
  const a = stack.browser(), b = stack.browser();
  await uploadReady(a, 'x.txt', 'Old text.'); await uploadReady(b, 'y.txt', 'Fresh text.');
  const aFolder = `${stack.dir}/sessions/${sid(a)}`, bFolder = `${stack.dir}/sessions/${sid(b)}`;
  stack.app.sessions.sweep();                                // nobody has been idle for an hour yet
  assert.ok(existsSync(aFolder) && existsSync(bFolder));
  stack.app.sessions.close();                                // closes open handles (as the idle sweep would)
  const longAgo = new Date(Date.now() - 3 * 3600e3);
  utimesSync(aFolder, longAgo, longAgo);                     // visitor A last came back three hours ago
  stack.app.sessions.sweep();
  assert.ok(!existsSync(aFolder), 'expired session deleted');
  assert.ok(existsSync(bFolder), 'recent session kept');
});

test('the number of sessions is capped with a clear message', async t => {
  const stack = await startStack({ env: { MAX_SESSIONS: '2' } }); t.after(() => stack.stop());
  assert.equal((await stack.browser().get('/documents')).status, 200);
  assert.equal((await stack.browser().get('/documents')).status, 200);
  const third = await stack.browser().get('/documents');
  assert.equal(third.status, 503);
  assert.match(third.body.error, /at capacity/);
});

test('the document limit per session and safe file names', async t => {
  const stack = await startStack({ env: { MAX_DOCS_PER_SESSION: '2' } }); t.after(() => stack.stop());
  await uploadReady(stack, '..\\..\\evil/../../name.txt', 'First document text.');
  assert.deepEqual((await stack.docs()).map(d => d.name), ['name.txt']); // path parts removed
  await uploadReady(stack, 'two.txt', 'Second document text.');
  const third = await stack.upload('three.txt', makeTxt('Third.'), 'text/plain');
  assert.equal(third.status, 409);
  assert.match(third.body.error, /up to 2 documents/);
  const [first] = await stack.docs();
  assert.equal((await stack.del('/documents/' + first.id)).status, 204);
  assert.equal((await stack.upload('three.txt', makeTxt('Third.'), 'text/plain')).status, 202); // room again
});
