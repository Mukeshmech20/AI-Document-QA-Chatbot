// Starts the REAL production entry point (`node src/server.js`) as a separate process, configured the way Render configures it
// (AI_PROVIDER=cloudflare, PORT, HOST=0.0.0.0, ALLOW_REMOTE_ACCESS), with the Cloudflare API replaced by the local fake.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import net from 'node:net';
import { startMockCloudflare } from '../helpers/mockCloudflare.js';
import { sessionFetch } from '../helpers/session.js';
import { makePdf, makeDocx, makeTxt } from '../helpers/documents.js';

const freePort = () => new Promise(r => { const s = net.createServer().listen(0, () => { const { port } = s.address(); s.close(() => r(port)); }); });

async function boot(t, env) {
  const port = await freePort(), dir = mkdtempSync(`${tmpdir()}/qa-server-`);
  const child = spawn(process.execPath, ['src/server.js'], { env: { PATH: process.env.PATH, PORT: String(port), DATA_DIR: dir, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', d => { out += d; }); child.stderr.on('data', d => { out += d; });
  t.after(() => { child.kill('SIGKILL'); rmSync(dir, { recursive: true, force: true }); });
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(`http://127.0.0.1:${port}/healthz`)).ok) break; } catch { /* not up yet */ }
    await new Promise(r => setTimeout(r, 100));
    if (child.exitCode !== null) throw new Error('server exited: ' + out);
  }
  return { port, dir, child, output: () => out, base: `http://127.0.0.1:${port}` };
}

test('production server: Render-style configuration, health check, frontend, upload + question answering for PDF, DOCX and TXT', async t => {
  const dist = new URL('../../dist/', import.meta.url).pathname, built = existsSync(dist + 'index.html');
  if (!built) { mkdirSync(dist, { recursive: true }); writeFileSync(dist + 'index.html', '<!doctype html><div id="root"></div>'); }
  t.after(() => { if (!built) rmSync(dist, { recursive: true, force: true }); });
  const secret = 'cf-render-secret-token-98765';
  const mock = await startMockCloudflare({ token: secret }); t.after(() => mock.close());
  const srv = await boot(t, { AI_PROVIDER: 'cloudflare', HOST: '0.0.0.0', ALLOW_REMOTE_ACCESS: 'true', TRUST_PROXY: '1', CLOUDFLARE_ACCOUNT_ID: mock.accountId, CLOUDFLARE_API_TOKEN: secret, CLOUDFLARE_API_BASE_URL: mock.baseUrl, SESSION_SECRET: 'render-generated-secret-value' });

  // startup log shows the provider and models, never a secret
  assert.match(srv.output(), /AI Provider: cloudflare/);
  assert.match(srv.output(), /Chat Model: @cf\/ibm-granite\/granite-4\.0-h-micro/);
  assert.match(srv.output(), /Embedding Model: @cf\/baai\/bge-small-en-v1\.5/);
  assert.ok(!srv.output().includes(secret), 'the token is never printed');
  assert.ok(!srv.output().includes(mock.accountId), 'the account id is never printed');

  assert.deepEqual(await (await fetch(srv.base + '/healthz')).json(), { status: 'ok' });
  assert.match(await (await fetch(srv.base + '/', { headers: { Accept: 'text/html' } })).text(), /id="root"/);

  const me = sessionFetch();
  const call = async (path, init) => { const r = await me(srv.base + '/api' + path, init); return { status: r.status, body: r.status === 204 ? null : await r.json() }; };
  const send = async (name, data) => { const f = new FormData(); f.append('file', new Blob([data]), name); const r = await call('/documents/upload', { method: 'POST', body: f }); assert.equal(r.status, 202, JSON.stringify(r.body)); return r.body.id; };
  const ids = [
    await send('plan.pdf', makePdf([['Intro page.'], ['The Zephyr budget is 40000 euros.']])),
    await send('notes.docx', await makeDocx(['The Vega server is patched on Sundays.'])),
    await send('menu.txt', makeTxt('Tea is served at noon in the garden.'))
  ];
  for (let i = 0; i < 200; i++) { const docs = (await call('/documents')).body; if (docs.every(d => d.status !== 'processing')) break; await new Promise(r => setTimeout(r, 50)); }
  assert.deepEqual((await call('/documents')).body.map(d => d.status), ['ready', 'ready', 'ready']);

  const ask = async question => { const r = await call('/chat', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ question }) }); assert.equal(r.status, 200, JSON.stringify(r.body)); return (await call('/chat/' + r.body.chatId)).body.messages.at(-1); };
  const pdf = await ask('What is the Zephyr budget?');
  assert.deepEqual([pdf.status, pdf.sources[0].document, pdf.sources[0].page], ['answered', 'plan.pdf', 2]);
  const docx = await ask('When is the Vega server patched?');
  assert.deepEqual([docx.status, docx.sources[0].document, docx.sources[0].passage], ['answered', 'notes.docx', 1]);
  const txt = await ask('When is tea served in the garden?');
  assert.deepEqual([txt.status, txt.sources[0].document], ['answered', 'menu.txt']);
  assert.equal((await ask('Who won the football match?')).status, 'insufficient');
  assert.ok(ids.length === 3);

  // another visitor on the same running server sees nothing
  const other = sessionFetch();
  const theirs = await (await other(srv.base + '/api/documents')).json();
  assert.deepEqual(theirs, []);
  assert.ok(!JSON.stringify(await (await me(srv.base + '/api/health')).json()).includes(secret));

  // graceful shutdown on SIGTERM (what Render sends on every deploy)
  srv.child.kill('SIGTERM');
  const code = await new Promise(r => srv.child.on('exit', r));
  assert.equal(code, 0);
});

test('server refuses to start on a public interface without ALLOW_REMOTE_ACCESS, and rejects unknown providers', async () => {
  const run = env => new Promise(r => {
    const c = spawn(process.execPath, ['src/server.js'], { env: { PATH: process.env.PATH, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = ''; c.stdout.on('data', d => { out += d; }); c.stderr.on('data', d => { out += d; });
    c.on('exit', code => r({ code, out }));
  });
  const a = await run({ HOST: '0.0.0.0' });
  assert.equal(a.code, 1); assert.match(a.out, /Refusing to listen/);
  const b = await run({ AI_PROVIDER: 'openai' });
  assert.equal(b.code, 1); assert.match(b.out, /Unsupported AI_PROVIDER "openai"/);
  assert.match(b.out, /"ollama".*"cloudflare"/);
});
