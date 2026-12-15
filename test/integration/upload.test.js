// Integration tests: real generated PDF, DOCX and TXT files are uploaded through POST /api/documents/upload.
// Real in this file: Express app, multer, extraction (unpdf / mammoth), chunking, SQLite, FAISS, the app's Cloudflare client code.
// MOCKED in this file: the Cloudflare Workers AI service (a local fake HTTP server, see test/helpers/mockCloudflare.js). Nothing here calls Cloudflare.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import faiss from 'faiss-node';
import { startStack } from '../helpers/stack.js';
import { makePdf, makeDocx, makeTxt } from '../helpers/documents.js';

const STAGES = ['extracting', 'chunking', 'embedding', 'indexing', 'completed'];
const sha256 = buf => createHash('sha256').update(buf).digest('hex');
const embeddingInputs = mock => mock.calls('/embeddings').flatMap(r => r.body.input);

/** Reads what the app really persisted: SQLite rows and the FAISS index file. */
function readStore(dir) {
  const sql = new DatabaseSync(`${dir}/app.db`, { readOnly: true });
  try {
    const rows = t => sql.prepare(`SELECT data FROM ${t} ORDER BY rowid`).all().map(r => JSON.parse(r.data));
    return { documents: rows('documents'), chunks: rows('chunks') };
  } finally { sql.close(); }
}
const readIndex = dir => faiss.IndexFlatIP.read(`${dir}/faiss.index`);

/** Upload one file and wait until the backend has finished (completed or failed). */
async function uploadAndSettle(stack, name, data, type) {
  const res = await stack.upload(name, data, type);
  assert.equal(res.status, 202, JSON.stringify(res.body));
  return { accepted: res.body, doc: await stack.settle(res.body.id) };
}

test('PDF upload: extraction, metadata, chunking, indexing, retrieval and page citations', async t => {
  const stack = await startStack(); t.after(() => stack.stop());
  const pdf = makePdf([
    ['Quarterly revenue in Lisbon reached 4.2 million euros.', 'The Lisbon office employs forty engineers.'],
    ['The Zephyr project deadline is March 14.', 'Zephyr is led by Marta Ribeiro.'],
    ['Appendix: safety rules require helmets on all construction sites.']
  ]);
  const { accepted, doc } = await uploadAndSettle(stack, 'handbook.pdf', pdf, 'application/pdf');

  // Metadata
  assert.equal(accepted.status, 'processing');
  assert.equal(accepted.stage, 'extracting');
  assert.deepEqual([accepted.name, accepted.type, accepted.size, accepted.hash], ['handbook.pdf', 'pdf', pdf.length, sha256(pdf)]);
  assert.ok(!Number.isNaN(Date.parse(accepted.uploaded)));
  assert.equal(doc.status, 'ready');
  assert.equal(doc.stage, 'completed');
  assert.equal(doc.pageCount, 3);
  assert.equal(doc.chunkCount, 3); // chunks never cross pages, and each page is short
  assert.deepEqual(doc.history.map(h => h.stage), STAGES);

  // Extraction + chunking, as persisted in SQLite
  const store = readStore(stack.sessionDir());
  assert.equal(store.documents.length, 1);
  assert.deepEqual(store.chunks.map(c => c.page), [1, 2, 3]);
  assert.match(store.chunks[0].text, /Lisbon reached 4\.2 million euros\./);
  assert.match(store.chunks[0].text, /forty engineers/);
  assert.match(store.chunks[1].text, /deadline is March 14\./);
  assert.match(store.chunks[2].text, /require helmets/);
  assert.deepEqual(store.chunks.map(c => c.id), [0, 1, 2].map(i => `${doc.id}:${i}`));
  assert.ok(store.chunks.every(c => c.docId === doc.id && c.name === 'handbook.pdf' && c.model === 'cloudflare:@cf/baai/bge-small-en-v1.5' && c.vector.length === 384));
  assert.equal(doc.charCount, store.chunks.reduce((n, c) => n + c.text.length, 0));

  // Embedding request: the real client sent the stored chunks with the server-side key
  const calls = stack.mock.calls('/embeddings');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].authorization, `Bearer ${stack.mock.token}`);
  assert.equal(calls[0].body.model, '@cf/baai/bge-small-en-v1.5');
  assert.deepEqual(embeddingInputs(stack.mock), store.chunks.map(c => c.text));

  // Indexing: FAISS file holds exactly these vectors
  const index = readIndex(stack.sessionDir());
  assert.equal(index.ntotal(), 3);
  assert.equal(index.getDimension(), 384); // BGE Small EN v1.5 vectors are 384-dimensional
  assert.equal(index.getDimension(), store.chunks[0].vector.length);

  // Retrieval + citations: each question is answered from the right page
  const cases = [
    ['When is the Zephyr project deadline?', 2, /March 14/],
    ['How many engineers does the Lisbon office employ?', 1, /forty engineers/],
    ['Which rules require helmets?', 3, /helmets/]
  ];
  for (const [question, page, text] of cases) {
    const answer = await stack.ask(question);
    assert.equal(answer.status, 'answered', question);
    assert.equal(answer.sources.length, 1, question);
    const [source] = answer.sources;
    assert.deepEqual([source.ref, source.document, source.page], [1, 'handbook.pdf', page]);
    assert.match(source.excerpt, text);
    assert.equal(source.excerpt, store.chunks.find(c => c.id === source.chunk).text); // citation points at the stored chunk
    assert.match(answer.content, /\[1\]/);
  }
  // The model only ever received retrieved passages (one page here), never the whole document
  const lastChat = JSON.parse(stack.mock.calls('/chat/completions').at(-1).body.messages[1].content);
  assert.deepEqual(lastChat.passages.map(p => p.page), [3]);
});

test('PDF: invented citations are dropped and unrelated questions never reach the model', async t => {
  const stack = await startStack(); t.after(() => stack.stop());
  const { doc } = await uploadAndSettle(stack, 'facts.pdf', makePdf([['The Zephyr project deadline is March 14.']]), 'application/pdf');

  stack.mock.nextChatReply({ supported: true, answer: 'Deadline [1] and a made-up source [42].', citations: [1, 42] });
  const partly = await stack.ask('When is the Zephyr deadline?');
  assert.deepEqual(partly.sources.map(s => s.ref), [1]); // 42 does not exist among the retrieved passages

  stack.mock.nextChatReply({ supported: true, answer: 'Made up.', citations: [42] });
  assert.equal((await stack.ask('When is the Zephyr deadline?')).status, 'insufficient');

  const chatCallsBefore = stack.mock.calls('/chat/completions').length;
  const unrelated = await stack.ask('What is the recipe for chocolate cake?');
  assert.equal(unrelated.status, 'insufficient');
  assert.deepEqual(unrelated.sources, []);
  assert.equal(stack.mock.calls('/chat/completions').length, chatCallsBefore); // below the similarity threshold: no LLM call
  assert.equal(doc.status, 'ready');
});

test('DOCX upload: extraction, metadata, chunking, indexing, retrieval and citations', async t => {
  const stack = await startStack(); t.after(() => stack.stop());
  const docx = await makeDocx([
    { text: 'Employee Handbook', heading: true },
    'The vacation policy grants twenty five days of paid leave per year.',
    'Expense reports must be filed within thirty days of purchase.',
    'Questions about salary & benefits go to payroll@example.com.'
  ]);
  const { accepted, doc } = await uploadAndSettle(stack, 'handbook.docx', docx);

  assert.deepEqual([accepted.name, accepted.type, accepted.size, accepted.hash], ['handbook.docx', 'docx', docx.length, sha256(docx)]);
  assert.equal(doc.status, 'ready');
  assert.equal(doc.pageCount, null); // DOCX has no reliable page numbers
  assert.equal(doc.chunkCount, 1);
  assert.deepEqual(doc.history.map(h => h.stage), STAGES);

  const store = readStore(stack.sessionDir());
  assert.equal(store.chunks.length, 1);
  const [chunk] = store.chunks;
  assert.equal(chunk.page, null);
  assert.equal(chunk.text, [
    'Employee Handbook',
    'The vacation policy grants twenty five days of paid leave per year.',
    'Expense reports must be filed within thirty days of purchase.',
    'Questions about salary & benefits go to payroll@example.com.'
  ].join('\n\n'));
  assert.deepEqual(embeddingInputs(stack.mock), [chunk.text]);
  assert.equal(readIndex(stack.sessionDir()).ntotal(), 1);

  const answer = await stack.ask('How many days of paid vacation leave are granted?');
  assert.equal(answer.status, 'answered');
  assert.deepEqual(answer.sources.map(s => [s.document, s.page, s.chunk]), [['handbook.docx', null, chunk.id]]);
  assert.match(answer.sources[0].excerpt, /twenty five days/);
});

test('DOCX upload: a longer document is split into several chunks and the right one is retrieved', async t => {
  const stack = await startStack({ env: { CHUNK_SIZE: '300', CHUNK_OVERLAP: '50', MIN_SCORE: '0', TOP_K: '1' } }); t.after(() => stack.stop());
  const clauses = Array.from({ length: 40 }, (_, i) => `Clause ${i + 1}: the supplier shall deliver widget${i + 1} within ${i + 1} days.`);
  const { doc } = await uploadAndSettle(stack, 'contract.docx', await makeDocx(clauses));

  assert.equal(doc.status, 'ready');
  assert.ok(doc.chunkCount > 3, `expected several chunks, got ${doc.chunkCount}`);
  const { chunks } = readStore(stack.sessionDir());
  assert.equal(chunks.length, doc.chunkCount);
  assert.ok(chunks.every(c => c.page === null && c.text.length <= 300));
  for (let i = 1; i <= 40; i++) assert.ok(chunks.some(c => c.text.includes(`widget${i}`)), `widget${i} is in some chunk`); // nothing lost
  assert.equal(readIndex(stack.sessionDir()).ntotal(), chunks.length);

  const answer = await stack.ask('What about widget27?');
  assert.equal(answer.sources.length, 1);
  assert.match(answer.sources[0].excerpt, /widget27/);
  assert.equal(answer.sources[0].excerpt, chunks.find(c => c.id === answer.sources[0].chunk).text);
  assert.equal(answer.sources[0].page, null);
});

test('TXT upload: UTF-8, CRLF and non-ASCII file names are handled; metadata and citations are correct', async t => {
  const stack = await startStack(); t.after(() => stack.stop());
  const txt = makeTxt('Café Müller opens at nine.\nLa señora López trabaja en Zaragoza.\n日本語のテキストも読めます。\n', { crlf: true });
  const { accepted, doc } = await uploadAndSettle(stack, 'résumé_日本.txt', txt, 'text/plain');

  assert.equal(accepted.name, 'résumé_日本.txt');
  assert.deepEqual([accepted.type, accepted.size, accepted.hash], ['txt', txt.length, sha256(txt)]);
  assert.ok(txt.length > 'Café Müller opens at nine.'.length); // size is bytes, not characters
  assert.equal(doc.status, 'ready');
  assert.equal(doc.pageCount, null);
  assert.equal(doc.chunkCount, 1);
  assert.deepEqual(doc.history.map(h => h.stage), STAGES);

  const [chunk] = readStore(stack.sessionDir()).chunks;
  assert.ok(!chunk.text.includes('\r'));
  assert.equal(chunk.text, 'Café Müller opens at nine.\nLa señora López trabaja en Zaragoza.\n日本語のテキストも読めます。');
  assert.equal(readIndex(stack.sessionDir()).ntotal(), 1);

  const answer = await stack.ask('When does Café Müller open?');
  assert.equal(answer.status, 'answered');
  assert.deepEqual(answer.sources.map(s => [s.document, s.page]), [['résumé_日本.txt', null]]);
  assert.match(answer.sources[0].excerpt, /Café Müller opens at nine\./);
});

test('TXT upload: a long file is chunked with overlap, embedded in batches, indexed and retrieved', async t => {
  const stack = await startStack({ env: { CHUNK_SIZE: '200', CHUNK_OVERLAP: '40', MIN_SCORE: '0', TOP_K: '1' } }); t.after(() => stack.stop());
  const entries = Array.from({ length: 220 }, (_, i) => `Entry ${i + 1}: the keeper noted marker${i + 1} beside shelf${i + 1}.`);
  const text = Array.from({ length: 44 }, (_, p) => entries.slice(p * 5, p * 5 + 5).join(' ')).join('\n\n');
  const { doc } = await uploadAndSettle(stack, 'archive.txt', makeTxt(text), 'text/plain');

  assert.equal(doc.status, 'ready');
  const { chunks } = readStore(stack.sessionDir());
  assert.ok(chunks.length > 64, `need more than one embedding batch, got ${chunks.length} chunks`);
  assert.equal(doc.chunkCount, chunks.length);
  assert.ok(chunks.every(c => c.text.length <= 200 && c.page === null));
  // consecutive chunks overlap
  for (let i = 1; i < chunks.length; i++) assert.ok(chunks[i - 1].text.includes(chunks[i].text.slice(0, 15)), `chunk ${i} overlaps chunk ${i - 1}`);
  // nothing lost
  for (let i = 1; i <= 220; i++) assert.ok(chunks.some(c => c.text.includes(`marker${i} `)), `marker${i} is in some chunk`);
  // embeddings were requested in batches of at most 64 and covered every chunk exactly once
  const calls = stack.mock.calls('/embeddings');
  assert.equal(calls.length, Math.ceil(chunks.length / 64));
  assert.ok(calls.every(c => c.body.input.length <= 64));
  assert.deepEqual(embeddingInputs(stack.mock), chunks.map(c => c.text));
  assert.equal(readIndex(stack.sessionDir()).ntotal(), chunks.length);

  const answer = await stack.ask('Where is marker137?');
  assert.equal(answer.sources.length, 1);
  assert.match(answer.sources[0].excerpt, /marker137 /);
  assert.equal(answer.sources[0].excerpt, chunks.find(c => c.id === answer.sources[0].chunk).text);
});

test('PDF + DOCX + TXT together: scope selection, multi-document citations and restart persistence', async t => {
  const stack = await startStack(); t.after(() => stack.stop());
  const pdf = (await uploadAndSettle(stack, 'budget.pdf', makePdf([['The Apollo budget is approved for next year.']]), 'application/pdf')).doc;
  const docx = (await uploadAndSettle(stack, 'schedule.docx', await makeDocx(['The Apollo schedule is delayed until June.']))).doc;
  const txt = (await uploadAndSettle(stack, 'garden.txt', makeTxt('Unrelated gardening notes about tomatoes and basil.'), 'text/plain')).doc;
  assert.deepEqual((await stack.docs()).map(d => [d.name, d.type, d.status]), [['budget.pdf', 'pdf', 'ready'], ['schedule.docx', 'docx', 'ready'], ['garden.txt', 'txt', 'ready']]);

  const both = await stack.ask('What is the Apollo status?');
  assert.deepEqual(both.sources.map(s => [s.document, s.page]).sort(), [['budget.pdf', 1], ['schedule.docx', null]]);
  const onlyPdf = await stack.ask('What is the Apollo status?', [pdf.id]);
  assert.deepEqual(onlyPdf.sources.map(s => s.document), ['budget.pdf']);
  const calls = stack.mock.calls('/chat/completions').length;
  const wrongScope = await stack.ask('What is the Apollo status?', [txt.id]);
  assert.equal(wrongScope.status, 'insufficient');
  assert.equal(stack.mock.calls('/chat/completions').length, calls);

  // Restart: SQLite and the FAISS file are reloaded and still answer with citations
  await stack.restart();
  assert.deepEqual((await stack.docs()).map(d => d.status), ['ready', 'ready', 'ready']);
  assert.equal(readIndex(stack.sessionDir()).ntotal(), 3);
  assert.deepEqual((await stack.ask('What is the Apollo status?')).sources.map(s => s.document).sort(), ['budget.pdf', 'schedule.docx']);

  // Deleting a document removes its chunks and its vectors
  assert.equal((await stack.del('/documents/' + docx.id)).status, 204);
  assert.equal(readStore(stack.sessionDir()).chunks.length, 2);
  assert.equal(readIndex(stack.sessionDir()).ntotal(), 2);
  assert.deepEqual((await stack.ask('What is the Apollo status?')).sources.map(s => s.document), ['budget.pdf']);
});

test('uploads that must be rejected, or that fail during processing, are reported honestly', async t => {
  const stack = await startStack({ env: { MAX_FILE_MB: '0.002' } }); t.after(() => stack.stop());

  // Rejected immediately (no document is created)
  assert.equal((await stack.upload('setup.exe', 'MZ', 'application/octet-stream')).status, 415);
  assert.equal((await stack.upload('notes.md', '# hi', 'text/markdown')).status, 415);
  assert.equal((await stack.upload('real.pdf', makePdf([['Hello']]), 'image/png')).status, 415);
  const big = await stack.upload('big.txt', 'x'.repeat(5000), 'text/plain');
  assert.equal(big.status, 413);
  assert.match(big.body.error, /too large/);
  assert.deepEqual(await stack.docs(), []);

  // Accepted, then failed by the backend while extracting
  const failures = [
    ['fake.pdf', 'this is plain text, not a PDF', 'application/pdf', /real PDF, DOCX or UTF-8 TXT/],
    ['broken.pdf', '%PDF-1.4\nthis is not a valid pdf body', 'application/pdf', /could not be read/],
    ['broken.docx', 'PK\u0003\u0004 not really a zip', undefined, /could not be read/],
    ['empty.txt', '', 'text/plain', /empty/],
    ['binary.txt', Buffer.from([65, 0, 66, 0]), 'text/plain', /real PDF, DOCX or UTF-8 TXT/],
    ['scanned.pdf', makePdf([[]]), 'application/pdf', /No text found/]
  ];
  for (const [name, data, type, message] of failures) {
    const { doc } = await uploadAndSettle(stack, name, data, type);
    assert.equal(doc.status, 'failed', name);
    assert.equal(doc.stage, 'failed', name);
    assert.equal(doc.failedStage, 'extracting', name);
    assert.match(doc.error, message, name);
    assert.equal(doc.chunkCount, undefined, name);
  }
  assert.equal(readStore(stack.sessionDir()).chunks.length, 0);
  assert.equal(stack.mock.calls('/embeddings').length, 0); // nothing unreadable was ever sent to the provider
  assert.equal((await stack.ask('anything')).httpStatus, 409);

  // A duplicate of a successfully processed file is refused; a failed file can be uploaded again
  const ok = makeTxt('Tea is served at noon.');
  await uploadAndSettle(stack, 'tea.txt', ok, 'text/plain');
  assert.equal((await stack.upload('tea-copy.txt', ok, 'text/plain')).status, 409);
  assert.equal((await stack.upload('empty-again.txt', '', 'text/plain')).status, 202);
});
