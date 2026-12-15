import test from 'node:test';
import assert from 'node:assert/strict';
import { extractJson, normaliseAnswer, citationNumber, inlineCitations } from '../../src/services/structured.js';

test('extractJson finds JSON in clean, fenced and chatty replies', () => {
  assert.deepEqual(extractJson('{"a":1}'), { a: 1 });
  assert.deepEqual(extractJson('```json\n{"a":1}\n```'), { a: 1 });
  assert.deepEqual(extractJson('Here you go: {"a":"x } y"} hope that {helps}'), { a: 'x } y' }); // braces inside strings and in prose
  assert.deepEqual(extractJson('{not json} then {"a":2}'), { a: 2 }); // first invalid block is skipped
  assert.deepEqual(extractJson('{"outer":{"inner":[1,2]}} trailing {"b":1}'), { outer: { inner: [1, 2] } });
});
test('extractJson returns null for missing, truncated or non-object JSON', () => {
  for (const bad of ['', null, undefined, 'no json here', '{"answer": "unfinished', '[1,2,3]', '"just a string"']) assert.equal(extractJson(bad), null, String(bad));
});
test('citation numbers are read from the many ways models write them', () => {
  assert.equal(citationNumber(2), 2);
  assert.equal(citationNumber('3'), 3);
  assert.equal(citationNumber('[4]'), 4);
  assert.equal(citationNumber('Passage 5'), 5);
  assert.equal(citationNumber({ id: 6 }), 6);
  for (const bad of [0, -1, 1.5, 'none', null, undefined, {}]) assert.equal(citationNumber(bad), null, String(bad));
  assert.deepEqual(inlineCitations('A [1] and B [2, 3] and [4][5] but not [x] or (6)'), [1, 2, 3, 4, 5]);
});
test('normaliseAnswer: strict, sloppy and plain-text replies end in the same shape', () => {
  assert.deepEqual(normaliseAnswer('{"supported":true,"answer":"Yes [1]","citations":[1]}'), { supported: true, answer: 'Yes [1]', citations: [1], listed: 1 });
  const sloppy = normaliseAnswer('```json\n{"supported":"true","answer":"Yes [1] [2]","citations":["[1]","passage 2"]}\n```');
  assert.deepEqual([sloppy.supported, sloppy.citations], [true, [1, 2]]);
  assert.equal(normaliseAnswer('{"answer":"x [3]"}').supported, null); // flag missing
  assert.deepEqual(normaliseAnswer('{"answer":"x [3]"}').citations, [3]); // taken from the inline marker
  assert.equal(normaliseAnswer('{"supported":"no","answer":""}').supported, false);
  assert.deepEqual(normaliseAnswer({ response: ['line one', 'line two'], sources: 2 }).answer, 'line one\nline two');
  const plain = normaliseAnswer('The phone number is 555-0100 [2].');
  assert.deepEqual([plain.plain, plain.answer, plain.citations], [true, 'The phone number is 555-0100 [2].', [2]]);
});
test('normaliseAnswer rejects empty replies', () => {
  for (const empty of ['', '   ', '```json\n```', null]) assert.throws(() => normaliseAnswer(empty), /empty/);
});
