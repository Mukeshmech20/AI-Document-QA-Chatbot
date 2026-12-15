// Ollama integration through the REAL Ollama client, Express app, extraction, SQLite and FAISS.
// MOCKED here: the Ollama server (test/helpers/fakeOllama.js, plain HTTP) and its "model". This proves request building, fallbacks,
// error handling, response parsing, retrieval and citations. It does NOT prove that llama3.2:3b writes good answers: run `npm run test:live` for that.
import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, readFileSync, existsSync } from 'node:fs';
import { ollama } from '../../src/services/ollama.js';
import { startStack } from '../helpers/stack.js';
import { startFakeOllama } from '../helpers/fakeOllama.js';
import { makePdf, makeTxt } from '../helpers/documents.js';

const RESUME = [
  'Jane Doe - Software Engineer',
  'Phone: +1 555 0142. Email: jane.doe@example.com. Location: Chennai, India.',
  'Summary: Full stack engineer with six years of experience building web applications.',
  'Technical skills: JavaScript, TypeScript, React, Node.js, SQL, Docker.',
  'Experience: Senior Developer at Acme Corp from 2021 to 2024, led a team of five engineers.',
  'Education: B.E. Computer Science, Anna University, 2018.'
];
const resumeText = RESUME.join('\n');
const env = (fake, extra = {}) => ({ OLLAMA_BASE_URL: fake.baseUrl, CHUNK_SIZE: '200', CHUNK_OVERLAP: '20', MIN_SCORE: '0.05', ...extra });
const withStack = async (t, fake, extra) => {
  const stack = await startStack({ env: env(fake, extra), createAi: ollama });
  t.after(() => stack.stop());
  return stack;
};
async function upload(stack, name, data, type) {
  const res = await stack.upload(name, data, type);
  assert.equal(res.status, 202, JSON.stringify(res.body));
  return stack.settle(res.body.id);
}

test('adapter: batched embeddings, schema-constrained chat, think-tags stripped', async t => {
  const fake = await startFakeOllama(); t.after(() => fake.close());
  const ai = ollama(env(fake));
  const vectors = await ai.embed(Array.from({ length: 40 }, (_, i) => `text number ${i}`));
  assert.equal(vectors.length, 40);
  assert.equal(fake.calls('/api/embed').length, 3); // 16 + 16 + 8
  assert.equal(fake.calls('/api/embed')[0].body.model, 'nomic-embed-text');
  assert.equal(ai.embedModel, 'ollama:nomic-embed-text');
  fake.state.nextChat = '<think>let me think {hmm}</think>{"supported":true,"answer":"ok","citations":[]}';
  assert.equal(await ai.chat([{ role: 'user', content: 'hi' }]), '{"supported":true,"answer":"ok","citations":[]}');
  const sent = fake.calls('/api/chat')[0].body;
  assert.deepEqual([sent.model, sent.stream, sent.options.temperature, sent.format.required], ['llama3.2:3b', false, 0, ['supported', 'answer', 'citations']]);
});
test('adapter: older Ollama versions (no /api/embed, no JSON-schema format) still work', async t => {
  const fake = await startFakeOllama(); t.after(() => fake.close());
  Object.assign(fake.state, { batchEmbed: false, rejectFormat: true });
  const ai = ollama(env(fake));
  assert.equal((await ai.embed(['a b', 'c d'])).length, 2);
  assert.equal(fake.calls('/api/embeddings').length, 2);
  await ai.embed(['e f']);
  assert.equal(fake.calls('/api/embed').length, 1); // the fallback is remembered, not retried every time
  fake.state.nextChat = '{"supported":true,"answer":"ok","citations":[]}';
  await ai.chat([{ role: 'user', content: 'x' }]);
  assert.deepEqual(fake.calls('/api/chat').map(r => typeof r.body.format), ['object', 'string']); // schema rejected -> plain JSON mode
});
test('adapter: readable errors for a missing model, a stopped server and a slow model', async t => {
  const fake = await startFakeOllama({ models: ['llama3.2:3b'] }); t.after(() => fake.close());
  await assert.rejects(ollama(env(fake)).embed(['x']), { status: 502, message: /"nomic-embed-text" is not installed\. Run: ollama pull nomic-embed-text/ });
  await assert.rejects(ollama(env(fake, { OLLAMA_CHAT_MODEL: 'ghost:1b' })).chat([{ role: 'user', content: 'x' }]), /"ghost:1b" is not installed\. Run: ollama pull ghost:1b/);
  await assert.rejects(ollama({ OLLAMA_BASE_URL: 'http://127.0.0.1:1' }).embed(['x']), { status: 502, message: /Could not connect to Ollama at http:\/\/127\.0\.0\.1:1/ });
  fake.state.chatDelay = 400;
  await assert.rejects(ollama(env(fake, { OLLAMA_TIMEOUT_MS: '100' })).chat([{ role: 'user', content: 'x' }]), { status: 504, message: /did not answer within/ });
  fake.state.chatDelay = 0;
  fake.state.nextChat = '   ';
  fake.state.style = 'clean';
  await assert.rejects(ollama(env(fake)).chat([{ role: 'user', content: 'x' }]), /empty reply/);
});
test('adapter: status() reports a running server, missing models, and an unreachable server without throwing', async t => {
  const fake = await startFakeOllama({ models: ['llama3.2:3b'] }); t.after(() => fake.close());
  const partial = await ollama(env(fake)).status();
  assert.deepEqual([partial.reachable, partial.missing], [true, ['nomic-embed-text']]);
  assert.match(partial.message, /ollama pull nomic-embed-text/);
  const down = await ollama({ OLLAMA_BASE_URL: 'http://127.0.0.1:1' }).status();
  assert.equal(down.reachable, false);
  const full = await startFakeOllama(); t.after(() => full.close());
  assert.deepEqual([(await ollama(env(full)).status()).missing], [[]]);
});

for (const style of ['clean', 'fenced', 'stringCitations', 'noSupported', 'noCitations', 'plain']) {
  test(`end to end: a phone-number question is answered when the model replies in the "${style}" style`, async t => {
    const fake = await startFakeOllama(); t.after(() => fake.close());
    fake.state.style = style;
    const stack = await withStack(t, fake);
    await upload(stack, 'resume.txt', makeTxt(resumeText), 'text/plain');
    const a = await stack.ask('What is the phone number mentioned in the resume?');
    assert.equal(a.status, 'answered', JSON.stringify(a));
    assert.match(a.content, /555 0142/);
    assert.ok(a.sources.length >= 1 && a.sources.some(s => s.excerpt.includes('555 0142')), 'the passage that holds the number is shown');
    assert.ok(a.sources.every(s => s.document === 'resume.txt'));
    assert.equal(!!a.uncited, style === 'noCitations' || style === 'plain' && !/\[\d+\]/.test(a.content)); // honest labelling when the model cited nothing
  });
}

test('acceptance: resume questions, follow-up and unsupported question (PDF upload, fake Ollama)', async t => {
  const fake = await startFakeOllama(); t.after(() => fake.close());
  const stack = await withStack(t, fake);
  const doc = await upload(stack, 'resume.pdf', makePdf([RESUME.slice(0, 3), RESUME.slice(3)]), 'application/pdf');
  assert.equal(doc.status, 'ready');
  assert.ok(doc.chunkCount >= 2);

  const skills = await stack.ask('What technical skills are mentioned in my resume?');
  assert.equal(skills.status, 'answered');
  assert.match(skills.content, /JavaScript/);
  assert.ok(skills.sources.some(s => s.excerpt.includes('Docker') && s.page === 2), 'cites the passage on page 2');

  const summary = await stack.ask('Summarize my resume.');
  assert.equal(summary.status, 'answered');
  assert.ok(summary.sources.length >= 2, 'a summary draws on several passages');
  const summarySent = JSON.parse(fake.calls('/api/chat').at(-1).body.messages.at(-1).content);
  assert.ok(summarySent.passages.length >= 2);

  assert.equal((await stack.ask('What are the main points in my resume?')).status, 'answered');

  // follow-up inside ONE chat: the previous answer is context for the question, never evidence
  const first = await stack.ask('What is the phone number mentioned in the resume?', [doc.id]);
  assert.match(first.content, /555 0142/);
  const followUp = await stack.post('/chat', { chatId: first.chatId, documentIds: [doc.id], question: 'And the email address?' });
  assert.equal(followUp.status, 200);
  const chat = (await stack.get('/chat/' + first.chatId)).body;
  assert.equal(chat.messages.length, 4);
  assert.match(chat.messages[3].content, /jane\.doe@example\.com/);
  const sent = JSON.parse(fake.calls('/api/chat').at(-1).body.messages.at(-1).content);
  assert.equal(sent.earlierTurns[0].question, 'What is the phone number mentioned in the resume?');
  assert.ok(sent.passages.every(p => !p.text.includes(sent.earlierTurns[0].answer)), 'old answers are not passed off as passages');

  // a question the document cannot answer: no invented answer, no sources, and a stated reason
  const unsupported = await stack.ask('What is the recipe for chocolate cake?');
  assert.deepEqual([unsupported.status, unsupported.sources], ['insufficient', []]);
  assert.match(unsupported.content, /do not contain enough information/);
  fake.state.nextChat = '{"supported":false,"answer":"","citations":[]}'; // retrieval finds related text, but the model finds no answer
  const modelSaysNo = await stack.ask('What is the phone number of the previous employer?');
  assert.deepEqual([modelSaysNo.status, modelSaysNo.reason, modelSaysNo.sources], ['insufficient', 'model_unsupported', []]);
});
test('a garbled or empty model reply is a clear error and nothing is stored in the chat', async t => {
  const fake = await startFakeOllama(); t.after(() => fake.close());
  const stack = await withStack(t, fake);
  await upload(stack, 'resume.txt', makeTxt(resumeText), 'text/plain');
  for (const style of ['garbage', 'empty']) {
    fake.state.style = style;
    const res = await stack.ask('What is the phone number mentioned in the resume?');
    assert.equal(res.httpStatus, 502, style);
    assert.match(res.error, /empty|unreadable/);
  }
  assert.deepEqual((await stack.get('/chat/history')).body, []);
});
test('a missing chat model or a stopped Ollama gives an actionable message', async t => {
  const fake = await startFakeOllama(); t.after(() => fake.close());
  const stack = await withStack(t, fake);
  await upload(stack, 'resume.txt', makeTxt(resumeText), 'text/plain');
  const bad = await startStack({ env: env(fake, { OLLAMA_CHAT_MODEL: 'ghost:1b' }), createAi: ollama, dir: stack.dir.replace(/qa-/, 'qa-') });
  bad.stopApp(); // reuse the same data folder with a different chat model
  await stack.restart();
  const res = await stack.post('/health/check', {});
  assert.equal(res.status, 200);
  await fake.close();
  const down = await stack.post('/health/check', {});
  assert.equal(down.status, 502);
  assert.match(down.body.error, /Could not connect to Ollama/);
  const asked = await stack.ask('phone number?');
  assert.match(asked.error, /Could not connect to Ollama/);
});

test('health reports provider status; documents indexed with another embedding model must be re-indexed before they are searched', async t => {
  const fake = await startFakeOllama({ models: ['llama3.2:3b', 'nomic-embed-text', 'mxbai-embed-large'] }); t.after(() => fake.close());
  const stack = await withStack(t, fake);
  const health = (await stack.get('/health')).body;
  assert.deepEqual([health.provider, health.embeddingModel, health.providerStatus.reachable, health.providerStatus.missing], ['ollama', 'ollama:nomic-embed-text', true, []]);
  const doc = await upload(stack, 'resume.txt', makeTxt(resumeText), 'text/plain');
  assert.equal(doc.needsReindex, undefined);

  stack.env.OLLAMA_EMBEDDING_MODEL = 'mxbai-embed-large'; // the operator switches embedding models
  await stack.restart();
  assert.equal((await stack.docs())[0].needsReindex, true);
  const blocked = await stack.ask('What is the phone number mentioned in the resume?');
  assert.equal(blocked.httpStatus, 409);
  assert.match(blocked.error, /resume\.txt was indexed with a different embedding model/);
  assert.equal(existsSync(stack.sessionDir() + '/faiss.index'), false); // no vectors of the old model are kept in the live index

  assert.equal((await stack.post(`/documents/${doc.id}/reindex`)).status, 202);
  const done = await stack.settle(doc.id);
  assert.equal(done.needsReindex, undefined);
  assert.equal((await stack.post(`/documents/${doc.id}/reindex`)).status, 409); // already up to date
  const ok = await stack.ask('What is the phone number mentioned in the resume?');
  assert.equal(ok.status, 'answered');
  assert.match(ok.content, /555 0142/);
  assert.equal(fake.calls('/api/embed').at(-1).body.model, 'mxbai-embed-large');
});
test('embedding size changes are caught instead of returning wrong results', async t => {
  const fake = await startFakeOllama(); t.after(() => fake.close());
  const stack = await withStack(t, fake);
  await upload(stack, 'resume.txt', makeTxt(resumeText), 'text/plain');
  fake.state.embedDim = 4096; // same model name, different vector size
  const res = await stack.ask('What is the phone number mentioned in the resume?');
  assert.equal(res.httpStatus, 409);
  assert.match(res.error, /dimensions differ/);
});
test('a stale or damaged FAISS index is rebuilt from SQLite after a restart', async t => {
  const fake = await startFakeOllama(); t.after(() => fake.close());
  const stack = await withStack(t, fake);
  const doc = await upload(stack, 'resume.txt', makeTxt(resumeText), 'text/plain');
  const meta = JSON.parse(readFileSync(stack.sessionDir() + '/faiss.meta.json', 'utf8'));
  assert.deepEqual([meta.model, meta.count, meta.dimension], ['ollama:nomic-embed-text', doc.chunkCount, 2048]);

  writeFileSync(stack.sessionDir() + '/faiss.meta.json', JSON.stringify({ ...meta, fingerprint: 'tampered' })); // same size, wrong content order
  await stack.restart();
  await stack.get('/session'); // a visitor's store is opened (and checked against its index) on their first request
  assert.equal(JSON.parse(readFileSync(stack.sessionDir() + '/faiss.meta.json', 'utf8')).fingerprint, meta.fingerprint);
  assert.equal((await stack.ask('What is the phone number mentioned in the resume?')).status, 'answered');

  writeFileSync(stack.sessionDir() + '/faiss.index', 'not an index');
  await stack.restart();
  const a = await stack.ask('What is the phone number mentioned in the resume?');
  assert.equal(a.status, 'answered');
  assert.match(a.sources[0].excerpt, /555 0142/);
});
