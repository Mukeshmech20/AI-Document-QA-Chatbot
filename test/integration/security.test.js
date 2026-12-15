// Security behaviour of the running app. The OpenAI service is mocked.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { startStack } from '../helpers/stack.js';
import { startMockOpenAI } from '../helpers/mockOpenAI.js';
import { makeTxt } from '../helpers/documents.js';

const KEY = 'sk-test-secret-key-1234567890';
const request = (url, headers) => new Promise((resolve, reject) => {
  const req = http.get(url, { headers }, res => { let data = ''; res.on('data', c => { data += c; }); res.on('end', () => resolve({ status: res.statusCode, body: data })); });
  req.on('error', reject);
});

test('the API key never appears in any API response, including provider errors', async t => {
  const mock = await startMockOpenAI({ apiKey: KEY }); t.after(() => mock.close());
  const stack = await startStack({ mock, env: { OPENAI_API_KEY: KEY } }); t.after(() => stack.stop());
  const seen = [];
  const collect = res => { seen.push(JSON.stringify(res.body)); return res; };

  const up = collect(await stack.upload('a.txt', makeTxt('Tea is served at noon.'), 'text/plain'));
  await stack.settle(up.body.id);
  for (const path of ['/health', '/settings', '/documents', '/chat/history', '/chat/does-not-exist']) collect(await stack.get(path));
  collect(await stack.post('/health/check', {}));
  collect(await stack.post('/chat', { question: 'tea?' }));
  mock.failEmbeddings(500); // provider error path
  const bad = collect(await stack.post('/health/check', {}));
  assert.equal(bad.status, 502);
  assert.equal(bad.body.error, 'AI provider request failed (HTTP 500).');

  assert.equal((await stack.get('/health')).body.configured, true); // only a boolean is exposed
  assert.ok(seen.length >= 9);
  assert.ok(seen.every(body => !body.includes(KEY)), 'no response contains the key');
  // The key is only ever sent server → provider, in the Authorization header
  assert.ok(mock.requests.length > 0 && mock.requests.every(r => r.authorization === `Bearer ${KEY}`));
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

test('ALLOW_REMOTE_ACCESS=true is the only way to accept other host names', async t => {
  const stack = await startStack({ env: { ALLOW_REMOTE_ACCESS: 'true' } }); t.after(() => stack.stop());
  assert.equal((await request(stack.url + '/health', { Host: 'docs.example.com' })).status, 200);
});
