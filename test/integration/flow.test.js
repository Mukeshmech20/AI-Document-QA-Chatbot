// Real PDF, DOCX and TXT files through the upload API, SQLite and FAISS. The AI provider is MOCKED.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import JSZip from 'jszip';
import { createApp } from '../../src/app.js';
import { cloudflare } from '../../src/services/cloudflare.js';
import { sessionFetch } from '../helpers/session.js';

function pdf(texts) {
  const pages = texts.map((t, i) => { const s = `BT /F1 12 Tf 20 100 Td (${t}) Tj ET`; return `${4 + i * 2} 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 300 200]/Contents ${5 + i * 2} 0 R/Resources<</Font<</F1 3 0 R>>>>>>endobj\n${5 + i * 2} 0 obj<</Length ${s.length}>>stream\n${s}\nendstream endobj\n`; });
  return `%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[${texts.map((_, i) => `${4 + i * 2} 0 R`).join(' ')}]/Count ${texts.length}>>endobj\n3 0 obj<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>endobj\n${pages.join('')}trailer<</Root 1 0 R>>\n%%EOF`;
}
test('upload, cite, reject unsupported, restart, delete', async () => {
  const zip = new JSZip();
  zip.file('[Content_Types].xml', '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>');
  zip.file('word/document.xml', '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>The rocket launches Friday.</w:t></w:r></w:p></w:body></w:document>');
  const words = ['cat', 'rocket', 'tea', 'moon'];
  let sent;
  const ai = { embedModel: 'mock', embed: async list => list.map(t => words.map(w => +t.toLowerCase().includes(w))),
    chat: async m => { sent = JSON.parse(m[1].content).passages; return JSON.stringify({ supported: true, answer: 'ok', citations: sent.map(p => p.id) }); } };
  const dir = mkdtempSync(tmpdir() + '/qa-');
  const fetch = sessionFetch(); // one browser: its cookie survives the server restart
  const start = () => { const app = createApp({ ai, dir, env: {} }), s = app.listen(0); return { url: `http://127.0.0.1:${s.address().port}/api`, stop: () => { s.close(); s.closeAllConnections(); app.close(); } }; };
  let a = start();
  for (const [name, data] of [['a.pdf', pdf(['Nothing here.', 'The cat is black.'])], ['b.docx', await zip.generateAsync({ type: 'uint8array' })], ['c.txt', 'Tea is served at noon.']]) {
    const body = new FormData(); body.append('file', new Blob([data]), name);
    assert.equal((await fetch(a.url + '/documents/upload', { method: 'POST', body })).status, 202);
  }
  const docs = async () => (await fetch(a.url + '/documents')).json();
  while ((await docs()).some(d => d.status === 'processing')) await new Promise(r => setTimeout(r, 50));
  assert.deepEqual((await docs()).map(d => d.status), ['ready', 'ready', 'ready']);
  const ask = async question => {
    const { chatId } = await (await fetch(a.url + '/chat', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ question }) })).json();
    return (await (await fetch(`${a.url}/chat/${chatId}`)).json()).messages[1];
  };
  a.stop(); a = start();
  const both = await ask('cat and rocket?');
  assert.deepEqual(both.sources.map(s => [s.document, s.page]).sort(), [['a.pdf', 2], ['b.docx', null]]);
  assert.deepEqual(both.sources.map(s => s.excerpt), sent.map(p => p.text));
  assert.equal((await ask('moon?')).status, 'insufficient');
  await fetch(`${a.url}/documents/${(await docs())[0].id}`, { method: 'DELETE' });
  assert.equal((await ask('cat?')).status, 'insufficient');
  a.stop();
});
test('invalid key, rate limit and network errors are reported', async t => {
  const ai = cloudflare({ CLOUDFLARE_ACCOUNT_ID: '0123456789abcdef0123456789abcdef', CLOUDFLARE_API_TOKEN: 'x' });
  t.mock.method(globalThis, 'fetch', async () => new Response('', { status: 401 }));
  await assert.rejects(ai.embed(['a']), /401/);
  t.mock.method(globalThis, 'fetch', async () => new Response('', { status: 429 }));
  await assert.rejects(ai.embed(['a']), /rate limiting/);
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('offline'); });
  await assert.rejects(ai.embed(['a']), /Could not reach/);
});
