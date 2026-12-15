// LIVE integration test: the real app talks to the REAL OpenAI API (embeddings + chat completions).
//
//   OPENAI_API_KEY=sk-... npm run test:live        (or put the key in .env)
//
// It costs a few cents. Exit codes:  0 = executed and passed,  1 = executed and FAILED,  2 = NOT executed (no key).
// It is never part of `npm test`. A skipped run is reported as NOT EXECUTED, never as a pass.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { once } from 'node:events';

try { process.loadEnvFile(); } catch { /* use the shell environment */ }

const provider = (process.env.AI_PROVIDER || 'ollama').toLowerCase();
const notExecuted = why => {
  console.log(['', '==============================================================', ` LIVE ${provider.toUpperCase()} TEST: NOT EXECUTED`, ` ${why}`, ' This is NOT a pass.', '==============================================================', ''].join('\n'));
  process.exit(2);
};
if (provider === 'openai' && !process.env.OPENAI_API_KEY) notExecuted('OPENAI_API_KEY is not set, so no request was sent to OpenAI.');

const { createApp } = await import('../src/app.js');
const { openai } = await import('../src/services/openai.js');
const { ollama } = await import('../src/services/ollama.js');
const { makePdf, makeDocx, makeTxt } = await import('../test/helpers/documents.js');

const env = { ...process.env, MIN_SCORE: process.env.MIN_SCORE ?? '0.25' };
const ai = provider === 'ollama' ? ollama(env) : openai(env);
const host = new URL(provider === 'ollama' ? env.OLLAMA_BASE_URL || 'http://127.0.0.1:11434' : env.OPENAI_BASE_URL || 'https://api.openai.com/v1').host;
if (provider === 'ollama') {
  const status = await ai.status();
  if (!status.reachable || status.missing.length) notExecuted(status.message);
}
const dir = mkdtempSync(`${tmpdir()}/qa-live-`);
const app = createApp({ ai, dir, env });
const server = app.listen(0, '127.0.0.1');
await once(server, 'listening');
const url = `http://127.0.0.1:${server.address().port}/api`;

const results = [];
async function step(name, fn) {
  try { await fn(); results.push({ name, ok: true }); console.log(`  PASS  ${name}`); }
  catch (e) { results.push({ name, ok: false, error: e.message }); console.log(`  FAIL  ${name}\n        ${e.message}`); }
}
const check = (condition, message) => { if (!condition) throw new Error(message); };
const call = async (path, options) => { const res = await fetch(url + path, options); return { status: res.status, body: res.status === 204 ? null : await res.json() }; };
const post = (path, data) => call(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
async function upload(name, data) {
  const body = new FormData(); body.append('file', new Blob([data]), name);
  const res = await call('/documents/upload', { method: 'POST', body });
  check(res.status === 202, `upload of ${name} returned HTTP ${res.status}: ${JSON.stringify(res.body)}`);
  for (let i = 0; i < 240; i++) {
    const doc = (await call('/documents')).body.find(d => d.id === res.body.id);
    if (doc.status !== 'processing') return doc;
    await new Promise(r => setTimeout(r, 500));
  }
  throw new Error(`${name} did not finish processing within 2 minutes`);
}
async function ask(question) {
  const res = await post('/chat', { question });
  check(res.status === 200, `chat returned HTTP ${res.status}: ${JSON.stringify(res.body)}`);
  return (await call('/chat/' + res.body.chatId)).body.messages.at(-1);
}
const expectAnswer = async (question, document, page, excerpt) => {
  const answer = await ask(question);
  check(answer.status === 'answered', `"${question}" was not answered (status ${answer.status})`);
  const source = answer.sources.find(s => s.document === document);
  check(source, `no citation from ${document}; got ${answer.sources.map(s => s.document).join(', ') || 'none'}`);
  check(source.page === page, `expected page ${page} in ${document}, got ${source.page}`);
  check(source.excerpt.toLowerCase().includes(excerpt), `cited excerpt does not contain "${excerpt}"`);
};

console.log(`\nLIVE ${provider.toUpperCase()} TEST: running against ${host} (chat: ${ai.chatModel}, embeddings: ${ai.embedModel})\n`);
if (provider === 'openai' && host !== 'api.openai.com') console.log(`  Note: OPENAI_BASE_URL points to ${host}, not api.openai.com.\n`);

try {
  await step('Provider connection (embeddings and chat) works', async () => {
    const res = await post('/health/check', {});
    check(res.status === 200, `HTTP ${res.status}: ${JSON.stringify(res.body)}`);
  });
  await step('PDF, DOCX and TXT upload, extract, chunk, embed and index', async () => {
    const files = [
      ['orion.pdf', makePdf([['The Orion library closes at 6 pm on Fridays.'], ['The Helios archive is located in Building 7, Room 204.']])],
      ['vega.docx', await makeDocx(['Server notes', 'The annual maintenance window for the Vega server is the first Sunday of March.'])],
      ['lyra.txt', makeTxt('Mira Okafor is the coordinator of the Lyra volunteer program.')]
    ];
    for (const [name, data] of files) {
      const doc = await upload(name, data);
      check(doc.status === 'ready' && doc.stage === 'completed' && doc.chunkCount >= 1, `${name}: ${doc.status}/${doc.stage} ${doc.error ?? ''}`);
    }
  });
  await step('PDF question is answered with a page-1 citation', () => expectAnswer('When does the Orion library close on Fridays?', 'orion.pdf', 1, '6 pm'));
  await step('PDF question is answered with a page-2 citation', () => expectAnswer('Where is the Helios archive located?', 'orion.pdf', 2, 'building 7'));
  await step('DOCX question is answered with a citation', () => expectAnswer('When is the maintenance window for the Vega server?', 'vega.docx', null, 'first sunday'));
  await step('TXT question is answered with a citation', () => expectAnswer('Who coordinates the Lyra volunteer program?', 'lyra.txt', null, 'mira okafor'));
  await step('a question the documents cannot answer is reported as insufficient', async () => {
    const answer = await ask('Who founded the Orion library?');
    check(answer.status === 'insufficient' && answer.sources.length === 0, `expected "insufficient", got "${answer.status}": ${answer.content}`);
  });
  await step('resume: skills, summary, main points, phone number, follow-up and an unsupported question', async () => {
    const resume = makeTxt(['Priya Raman - Data Engineer', 'Phone: +91 98765 43210. Email: priya.raman@example.com', 'Technical skills: Python, SQL, Apache Spark, Airflow, AWS.', 'Experience: Data Engineer at Northwind Analytics, 2020 to 2024. Built ETL pipelines that process 2 TB of data daily.', 'Education: B.Tech Information Technology, 2019.'].join('\n'));
    const doc = await upload('priya-resume.txt', resume);
    check(doc.status === 'ready', `resume: ${doc.status} ${doc.error ?? ''}`);
    const scope = { documentIds: [doc.id] };
    const q = async (question, extra = {}) => { const r = await post('/chat', { question, ...scope, ...extra }); check(r.status === 200, `HTTP ${r.status}: ${JSON.stringify(r.body)}`); return { chatId: r.body.chatId, ...(await call('/chat/' + r.body.chatId)).body.messages.at(-1) }; };
    const skills = await q('What technical skills are mentioned in my resume?');
    check(skills.status === 'answered' && /spark/i.test(skills.content), `skills: ${skills.status} ${skills.content}`);
    const summary = await q('Summarize my resume.');
    check(summary.status === 'answered' && summary.sources.length >= 1, `summary: ${summary.status} ${summary.content}`);
    check((await q('What are the main points in my resume?')).status === 'answered', 'main points were not answered');
    const phone = await q('What is the phone number mentioned in my resume?');
    check(phone.status === 'answered' && /98765\s?43210/.test(phone.content), `phone: ${phone.status} ${phone.content}`);
    check(phone.sources.some(s => s.excerpt.includes('98765')), 'the phone-number passage is not cited');
    const follow = await q('And what is the email address?', { chatId: phone.chatId });
    check(follow.status === 'answered' && /priya\.raman@example\.com/i.test(follow.content), `follow-up: ${follow.status} ${follow.content}`);
    const unknown = await q('What is the candidate\'s favourite colour?');
    check(unknown.status === 'insufficient' && unknown.sources.length === 0, `unsupported question was answered: ${unknown.content}`);
  });
} finally {
  server.close(); server.closeAllConnections(); app.close();
  rmSync(dir, { recursive: true, force: true });
}

const failed = results.filter(r => !r.ok);
console.log(`\n==============================================================\n LIVE ${provider.toUpperCase()} TEST: EXECUTED against ${host}\n ${results.length - failed.length} passed, ${failed.length} failed\n ${failed.length ? 'RESULT: FAILED' : 'RESULT: PASSED'}\n==============================================================\n`);
process.exit(failed.length ? 1 : 0);
