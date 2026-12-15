// The REAL Cloudflare client against a local FAKE Workers AI server. This proves request building, auth, batching,
// 384-dimension validation, quota handling and secret hygiene. It does NOT prove that Cloudflare accepts the request:
// that is the one live check left to `npm run test:live` with real credentials.
import test from 'node:test';
import assert from 'node:assert/strict';
import { cloudflare, EMBEDDING_DIMENSIONS } from '../../src/services/cloudflare.js';
import { withDailyBudget } from '../../src/services/budget.js';
import { startMockCloudflare } from '../helpers/mockCloudflare.js';

const setup = async (t, extra = {}) => {
  const mock = await startMockCloudflare(); t.after(() => mock.close());
  const env = { CLOUDFLARE_ACCOUNT_ID: mock.accountId, CLOUDFLARE_API_TOKEN: mock.token, CLOUDFLARE_API_BASE_URL: mock.baseUrl, ...extra };
  return { mock, ai: cloudflare(env), env };
};

test('uses the exact required models and the required 384-dimension size', async t => {
  const { ai, mock } = await setup(t);
  assert.equal(ai.chatModel, '@cf/ibm-granite/granite-4.0-h-micro');
  assert.equal(ai.embeddingModel, '@cf/baai/bge-small-en-v1.5');
  assert.equal(ai.embedModel, 'cloudflare:@cf/baai/bge-small-en-v1.5');
  assert.equal(EMBEDDING_DIMENSIONS['@cf/baai/bge-small-en-v1.5'], 384);
  assert.equal(ai.embedDim, 384);
  const [v] = await ai.embed(['hello world']);
  assert.equal(v.length, 384);
  assert.equal(mock.calls('/embeddings')[0].body.model, '@cf/baai/bge-small-en-v1.5');
});

test('the default endpoint is the Cloudflare OpenAI-compatible URL for the account', async t => {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => { calls.push({ url, init }); return Response.json({ data: [{ index: 0, embedding: new Array(384).fill(0.1) }] }); });
  const id = '0123456789abcdef0123456789abcdef';
  await cloudflare({ CLOUDFLARE_ACCOUNT_ID: id, CLOUDFLARE_API_TOKEN: 'tok' }).embed(['x']);
  assert.equal(calls[0].url, `https://api.cloudflare.com/client/v4/accounts/${id}/ai/v1/embeddings`);
  assert.equal(calls[0].init.headers.Authorization, 'Bearer tok');
  assert.equal(JSON.parse(calls[0].init.body).model, '@cf/baai/bge-small-en-v1.5');
});

test('embeddings are batched (50 per request) and returned in order', async t => {
  const { ai, mock } = await setup(t);
  const texts = Array.from({ length: 120 }, (_, i) => `text number ${i}`);
  const vectors = await ai.embed(texts);
  assert.equal(vectors.length, 120);
  assert.deepEqual(mock.calls('/embeddings').map(c => c.body.input.length), [50, 50, 20]);
  assert.ok(vectors.every(v => v.length === 384));
});

test('a wrong vector size from the provider is rejected instead of corrupting the index', async t => {
  const { ai, mock } = await setup(t);
  mock.setEmbedDim(768);
  await assert.rejects(ai.embed(['x']), /768-dimensional.*must return 384/);
});

test('chat: sends the model, JSON mode and a token cap; returns the reply text', async t => {
  const { ai, mock } = await setup(t);
  mock.nextChatReply({ supported: true, answer: 'ok', citations: [] });
  const out = await ai.chat([{ role: 'system', content: 's' }, { role: 'user', content: 'u' }]);
  assert.deepEqual(JSON.parse(out), { supported: true, answer: 'ok', citations: [] });
  const body = mock.calls('/chat/completions')[0].body;
  assert.deepEqual([body.model, body.temperature, body.response_format, body.max_tokens], ['@cf/ibm-granite/granite-4.0-h-micro', 0, { type: 'json_object' }, 900]);
});

test('chat: a model that rejects response_format is asked again without it, once, and remembered', async t => {
  const { ai, mock } = await setup(t);
  mock.rejectJsonMode();
  assert.ok(await ai.chat([{ role: 'user', content: JSON.stringify({ question: 'q', passages: [] }) }]));
  assert.equal(mock.calls('/chat/completions').length, 2);
  await ai.chat([{ role: 'user', content: 'again' }]);
  assert.equal(mock.calls('/chat/completions').length, 3); // no more failed attempts
  assert.equal(mock.calls('/chat/completions')[2].body.response_format, undefined);
});

test('quota exhaustion (429 / code 3036) stops immediately: one request, a clear message, no retry', async t => {
  const { ai, mock } = await setup(t);
  mock.failEmbeddings(429, 3036, 'You have used up your daily free allocation of 10,000 neurons.');
  await assert.rejects(ai.embed(['x']), e => e.status === 429 && /daily allocation is used up.*Nothing was charged.*00:00 UTC/.test(e.message));
  assert.equal(mock.calls('/embeddings').length, 1);
  mock.failEmbeddings(429, 9999, 'slow down');
  await assert.rejects(ai.embed(['x']), e => e.status === 429 && /rate limiting/.test(e.message));
  assert.equal(mock.calls('/embeddings').length, 2);
  mock.failChat(429, 3036, 'daily free allocation');
  await assert.rejects(ai.chat([{ role: 'user', content: 'x' }]), /daily allocation is used up/);
  assert.equal(mock.calls('/chat/completions').length, 1);
});

test('other provider errors map to readable messages', async t => {
  const { ai, mock } = await setup(t);
  const cases = [[403, 5035, /needs a paid Cloudflare plan/], [403, 10000, /Workers AI" permission/], [400, 5007, /does not know the model/], [503, 3040, /out of capacity/], [500, 1, /HTTP 500, code 1/]];
  for (const [status, code, pattern] of cases) {
    mock.failEmbeddings(status, code, 'details');
    await assert.rejects(ai.embed(['x']), e => pattern.test(e.message), `${status}/${code}`);
  }
  const wrongToken = cloudflare({ CLOUDFLARE_ACCOUNT_ID: mock.accountId, CLOUDFLARE_API_TOKEN: 'bad', CLOUDFLARE_API_BASE_URL: mock.baseUrl });
  await assert.rejects(wrongToken.embed(['x']), /rejected the API token \(HTTP 401\)/);
});

test('network failures and timeouts are readable, and the token never appears in any error', async t => {
  const token = 'cf-super-secret-token-value';
  const ai = cloudflare({ CLOUDFLARE_ACCOUNT_ID: '0123456789abcdef0123456789abcdef', CLOUDFLARE_API_TOKEN: token });
  t.mock.method(globalThis, 'fetch', async () => { throw new TypeError(`fetch failed for ${token}`); });
  await assert.rejects(ai.embed(['x']), e => /Could not reach Cloudflare/.test(e.message) && !e.message.includes(token));
  t.mock.method(globalThis, 'fetch', async () => { throw Object.assign(new Error('t'), { name: 'TimeoutError' }); });
  await assert.rejects(ai.chat([{ role: 'user', content: 'x' }]), /did not answer within 60 seconds/);
  t.mock.method(globalThis, 'fetch', async () => Response.json({ errors: [{ code: 1, message: `echo ${token}` }] }, { status: 500 }));
  await assert.rejects(ai.embed(['x']), e => !e.message.includes(token) && !String(e.stack).includes(token));
});

test('status() sends no request (it must not use free quota) and reports configuration problems', async t => {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (...a) => { calls.push(a); return Response.json({}); });
  assert.equal(cloudflare({}).configured, false);
  assert.match((await cloudflare({}).status()).message, /CLOUDFLARE_ACCOUNT_ID/);
  assert.match((await cloudflare({ CLOUDFLARE_ACCOUNT_ID: '0123456789abcdef0123456789abcdef' }).status()).message, /CLOUDFLARE_API_TOKEN/);
  assert.match((await cloudflare({ CLOUDFLARE_ACCOUNT_ID: 'short', CLOUDFLARE_API_TOKEN: 't' }).status()).message, /32-character/);
  const ok = cloudflare({ CLOUDFLARE_ACCOUNT_ID: '0123456789abcdef0123456789abcdef', CLOUDFLARE_API_TOKEN: 't' });
  assert.equal(ok.configured, true);
  assert.match((await ok.status()).message, /credentials are set/);
  assert.equal(calls.length, 0);
});

test('daily budget guard refuses calls BEFORE they reach the provider, and resets at 00:00 UTC', async () => {
  let clock = Date.parse('2026-12-15T23:59:00Z');
  const calls = { embed: 0, chat: 0 };
  const inner = { provider: 'cloudflare', embedModel: 'm', chatModel: 'c', embed: async t => { calls.embed++; return t.map(() => [1]); }, chat: async () => { calls.chat++; return 'x'; } };
  const ai = withDailyBudget(inner, { chatLimit: 2, embedLimit: 5, now: () => clock });
  assert.equal(ai.provider, 'cloudflare');
  await ai.chat([]); await ai.chat([]);
  await assert.rejects(ai.chat([]), e => e.status === 429 && /Nothing was charged/.test(e.message));
  await ai.embed(['a', 'b', 'c']);
  await assert.rejects(ai.embed(['a', 'b', 'c']), /daily free-usage limit/);
  assert.deepEqual(calls, { embed: 1, chat: 2 }); // the refused calls never left the server
  clock = Date.parse('2026-12-16T00:00:01Z');
  await ai.chat([]); await ai.embed(['a', 'b', 'c']);
  assert.deepEqual(calls, { embed: 2, chat: 3 });
});
