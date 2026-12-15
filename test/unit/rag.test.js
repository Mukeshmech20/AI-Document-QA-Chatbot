// RAG answer logic with a scripted model. Retrieval (FAISS) is real; the model is a stub that returns exactly the text under test.
import test from 'node:test';
import assert from 'node:assert/strict';
import { answer, isBroadQuestion, NONE_MESSAGE } from '../../src/services/rag.js';

const chunks = [
  { id: 'r:0', name: 'resume.txt', page: null, text: 'Jane Doe. Phone: +1 555 0100. Email: jane@example.com', vector: [1, 0, 0] },
  { id: 'r:1', name: 'resume.txt', page: null, text: 'Skills: JavaScript, SQL, Docker', vector: [0, 1, 0] },
  { id: 'r:2', name: 'resume.txt', page: null, text: 'Experience: Acme Corp 2020-2024', vector: [0, 0, 1] }
];
/** Embeds every query as [1,0,0] so chunk r:0 matches strongly and the others not at all. */
const scripted = (reply, seen = []) => ({ embedModel: 'x', embed: async t => { seen.push({ embed: t }); return t.map(() => [1, 0, 0]); }, chat: async m => { seen.push({ chat: m }); return typeof reply === 'string' ? reply : JSON.stringify(reply); } });

test('a sloppy but correct reply (string citations, no "supported" flag, fenced JSON) is answered with real citations', async () => {
  for (const reply of [
    '```json\n{"answer":"Phone +1 555 0100 [1]","citations":["[1]"]}\n```',
    'Sure:\n{"supported":"true","answer":"Phone +1 555 0100 [1]","citations":["passage 1"]}',
    { answer: 'Phone +1 555 0100 [1]' }, // no flag and no list: taken from the inline marker
    'Phone +1 555 0100 [1]' // not JSON at all
  ]) {
    const r = await answer({ question: 'phone number?', chunks, ai: scripted(reply) });
    assert.equal(r.status, 'answered', JSON.stringify(reply));
    assert.deepEqual(r.sources.map(s => [s.ref, s.chunk, s.cited]), [[1, 'r:0', true]]);
    assert.ok(r.sources[0].excerpt.includes('555 0100'));
  }
});
test('citations always point at passages that were really retrieved', async () => {
  const r = await answer({ question: 'phone?', chunks, ai: scripted({ supported: true, answer: 'a [1] b [7]', citations: [1, 7, 0, -2, 'x'] }) });
  assert.deepEqual(r.sources.map(s => s.ref), [1]);
  const bad = await answer({ question: 'phone?', chunks, ai: scripted({ supported: true, answer: 'made up [7]', citations: [7] }) });
  assert.deepEqual([bad.status, bad.reason, bad.sources, bad.answer], ['insufficient', 'invalid_citations', [], NONE_MESSAGE]);
});
test('a model that says "not supported" (or writes nothing) produces the clear "not enough information" reply', async () => {
  for (const [reply, reason] of [[{ supported: false, answer: '', citations: [] }, 'model_unsupported'], [{ supported: true, answer: '', citations: [] }, 'empty_answer']]) {
    const r = await answer({ question: 'phone?', chunks, ai: scripted(reply) });
    assert.deepEqual([r.status, r.reason, r.sources], ['insufficient', reason, []]);
  }
});
test('an answer without any citation keeps the retrieved passages, labelled as not individually cited', async () => {
  const r = await answer({ question: 'phone?', chunks, ai: scripted({ supported: true, answer: 'Her number is +1 555 0100.', citations: [] }) });
  assert.equal(r.status, 'answered');
  assert.equal(r.uncited, true);
  assert.ok(r.sources.length >= 1 && r.sources.every(s => s.cited === false));
});
test('an unusable model reply is a readable error, not a crash', async () => {
  await assert.rejects(answer({ question: 'phone?', chunks, ai: scripted('') }), /empty or unreadable/);
});
test('nothing above the threshold means no model call at all', async () => {
  const seen = [];
  const r = await answer({ question: 'recipe?', chunks: [{ ...chunks[1] }], ai: { ...scripted({}, seen), embed: async t => t.map(() => [1, 0, 0]) }, minScore: 0.5 });
  assert.deepEqual([r.status, r.reason], ['insufficient', 'below_threshold']);
  assert.equal(seen.filter(x => x.chat).length, 0);
});
test('summary-type questions get the passages in reading order and ignore the similarity threshold', async () => {
  assert.ok(['Summarize my resume', 'What are the main points?', 'give me an overview', 'What is this document about?'].every(isBroadQuestion));
  assert.ok(!['What is my phone number?', 'Which skills are listed?'].some(isBroadQuestion));
  const seen = [];
  await answer({ question: 'Summarize my resume', chunks, ai: scripted({ supported: true, answer: 'x [1]', citations: [1] }, seen), minScore: 0.9 });
  const sent = JSON.parse(seen.find(x => x.chat).chat.at(-1).content);
  assert.deepEqual(sent.passages.map(p => p.id), [1, 2, 3]);
  assert.ok(sent.passages[0].text.includes('Jane Doe') && sent.passages[2].text.includes('Acme'));
});
test('earlier answers are given to the model only as "earlierTurns", never as passages', async () => {
  const seen = [];
  await answer({ question: 'and the email?', history: ['phone number?'], turns: [{ question: 'phone number?', answer: 'It is 555 [1].' }], chunks, ai: scripted({ supported: true, answer: 'x [1]', citations: [1] }, seen) });
  const messages = seen.find(x => x.chat).chat, sent = JSON.parse(messages.at(-1).content);
  assert.deepEqual(sent.earlierTurns, [{ question: 'phone number?', answer: 'It is 555 [1].' }]);
  assert.ok(sent.passages.every(p => !p.text.includes('It is 555')));
  assert.match(messages[0].content, /NOT evidence/);
  assert.match(seen[0].embed[0], /phone number\?\nand the email\?/); // a short follow-up is embedded together with the previous question
});
