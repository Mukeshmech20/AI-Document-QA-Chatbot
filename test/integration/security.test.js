// Security behaviour of the running app. The Cloudflare service is mocked.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { startStack } from '../helpers/stack.js';
import { startMockCloudflare } from '../helpers/mockCloudflare.js';
import { makeTxt } from '../helpers/documents.js';

const TOKEN = 'cf-test-secret-token-1234567890';
const ADMIN = 'admin-secret-for-tests-xyz';
const request = (url, headers) => new Promise((resolve, reject) => {
  const req = http.get(url, { headers }, res => { let data = ''; res.on('data', c => { data += c; }); res.on('end', () => resolve({ status: res.statusCode, body: data, headers: res.headers })); });
  req.on('error', reject);
});

test('the Cloudflare token never appears in any API response, including provider errors', async t => {
  const mock = await startMockCloudflare({ token: TOKEN }); t.after(() => mock.close());
  const stack = await startStack({ mock, env: { CLOUDFLARE_API_TOKEN: TOKEN, ADMIN_TOKEN: ADMIN } }); t.after(() => stack.stop());
  const seen = [];
  const collect = res => { seen.push(JSON.stringify(res.body)); return res; };
  const admin = { Authorization: `Bearer ${ADMIN}` };

  const up = collect(await stack.upload('a.txt', makeTxt('Tea is served at noon.'), 'text/plain'));
  await stack.settle(up.body.id);
  for (const path of ['/health', '/settings', '/documents', '/session', '/chat/history', '/chat/does-not-exist']) collect(await stack.get(path));
  collect(await stack.post('/health/check', {}, admin));
  collect(await stack.post('/chat', { question: 'tea?' }));
  mock.failEmbeddings(500); // provider error path
  const bad = collect(await stack.post('/health/check', {}, admin));
  assert.equal(bad.status, 502);
  assert.equal(bad.body.error, 'Cloudflare Workers AI request failed (HTTP 500, code 9999).');

  const health = (await stack.get('/health')).body;
  assert.equal(health.configured, true); // only a boolean is exposed
  assert.ok(!JSON.stringify(health).includes(mock.accountId), 'the account id is not exposed either');
  assert.ok(seen.length >= 9);
  assert.ok(seen.every(body => !body.includes(TOKEN)), 'no response contains the token');
  // The token is only ever sent server → provider, in the Authorization header
  assert.ok(mock.requests.length > 0 && mock.requests.every(r => r.authorization === `Bearer ${TOKEN}`));
});

test('a provider that echoes the token in its error message cannot leak it to the client', async t => {
  const mock = await startMockCloudflare({ token: TOKEN }); t.after(() => mock.close());
  const stack = await startStack({ mock, env: { CLOUDFLARE_API_TOKEN: TOKEN, ADMIN_TOKEN: ADMIN } }); t.after(() => stack.stop());
  mock.failEmbeddings(400, 1234, `bad request for ${TOKEN}`);
  const res = await stack.post('/health/check', {}, { Authorization: `Bearer ${ADMIN}` });
  assert.equal(res.status, 502);
  assert.ok(!JSON.stringify(res.body).includes(TOKEN));
});

test('local-only by default: foreign Host headers and foreign Origins are refused', async t => {
  const stack = await startStack(); t.after(() => stack.stop());
  const base = stack.url + '/health';
  assert.equal((await request(base, {})).status, 200);
  assert.equal((await request(base, { Host: 'localhost:3000' })).status, 200);
  const rebinding = await request(base, { Host: 'evil.example' });
  assert.equal(rebinding.status, 403);
  assert.match(rebinding.body, /Host not allowed/);
  assert.equal((await request(base, { Host: '127.0.0.1.evil.example' })).status, 403);
  assert.equal((await request(base, { Origin: 'http://evil.example' })).status, 403);
});

test('ALLOW_REMOTE_ACCESS=true is the only way to accept other host names, and ALLOWED_HOSTS can narrow it', async t => {
  const stack = await startStack({ env: { ALLOW_REMOTE_ACCESS: 'true' } }); t.after(() => stack.stop());
  assert.equal((await request(stack.url + '/health', { Host: 'docs.example.com' })).status, 200);
  const narrow = await startStack({ env: { ALLOW_REMOTE_ACCESS: 'true', ALLOWED_HOSTS: 'docs.example.com' } }); t.after(() => narrow.stop());
  assert.equal((await request(narrow.url + '/health', { Host: 'docs.example.com' })).status, 200);
  assert.equal((await request(narrow.url + '/health', { Host: 'other.example.com' })).status, 403);
});

test('security headers are set on API responses, which are never cached', async t => {
  const stack = await startStack(); t.after(() => stack.stop());
  const { headers } = await request(stack.url + '/health', {});
  assert.equal(headers['x-content-type-options'], 'nosniff');
  assert.equal(headers['x-frame-options'], 'DENY');
  assert.match(headers['content-security-policy'], /default-src 'self'/);
  assert.equal(headers['cache-control'], 'no-store');
  assert.equal(headers['x-powered-by'], undefined);
});

test('administrator actions are disabled without ADMIN_TOKEN and need the exact token when it is set', async t => {
  const open = await startStack({ env: { ALLOW_REMOTE_ACCESS: 'true' } }); t.after(() => open.stop());
  // Hosted without ADMIN_TOKEN: the connection test (which spends free quota) and the purge are disabled for everyone.
  assert.equal((await open.post('/health/check', {})).status, 403);
  assert.equal((await open.post('/admin/purge', {})).status, 403);
  assert.equal((await open.post('/admin/purge', {}, { Authorization: 'Bearer ' })).status, 403);
  assert.equal(open.mock.requests.length, 0, 'no provider request was made');

  const guarded = await startStack({ env: { ALLOW_REMOTE_ACCESS: 'true', ADMIN_TOKEN: ADMIN } }); t.after(() => guarded.stop());
  assert.equal((await guarded.post('/admin/purge', {})).status, 403);
  assert.equal((await guarded.post('/admin/purge', {}, { Authorization: 'Bearer wrong' })).status, 403);
  assert.equal((await guarded.post('/health/check', {}, { Authorization: 'Bearer wrong' })).status, 403);
  assert.equal((await guarded.post('/health/check', {}, { Authorization: `Bearer ${ADMIN}` })).status, 200);
  const purge = await guarded.post('/admin/purge', {}, { Authorization: `Bearer ${ADMIN}` });
  assert.equal(purge.status, 200);
  assert.equal(typeof purge.body.deleted, 'number');
});

test('unknown API routes answer with JSON 404, and oversized JSON bodies are refused', async t => {
  const stack = await startStack(); t.after(() => stack.stop());
  assert.equal((await stack.get('/nope')).status, 404);
  const big = await stack.post('/chat', { question: 'x'.repeat(40000) });
  assert.equal(big.status, 413);
});
