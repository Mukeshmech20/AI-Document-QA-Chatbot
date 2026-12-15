import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { resolveBinding, isLoopbackHost } from '../../src/config.js';

test('binds to localhost by default and refuses public interfaces without explicit opt-in', () => {
  assert.deepEqual(resolveBinding({}), { host: '127.0.0.1', port: 3000, remote: false });
  assert.deepEqual(resolveBinding({ HOST: '::1', PORT: '8080' }), { host: '::1', port: 8080, remote: false });
  for (const HOST of ['0.0.0.0', '::', '192.168.1.20', 'example.com', '127.0.0.1.evil.com']) {
    assert.throws(() => resolveBinding({ HOST }), /no authentication/, HOST);
  }
  assert.deepEqual(resolveBinding({ HOST: '0.0.0.0', ALLOW_REMOTE_ACCESS: 'true' }), { host: '0.0.0.0', port: 3000, remote: true });
  assert.throws(() => resolveBinding({ ALLOW_REMOTE_ACCESS: 'yes', HOST: '0.0.0.0' }), /no authentication/); // only the exact value "true" counts
  assert.throws(() => resolveBinding({ PORT: 'abc' }), /Invalid PORT/);
  assert.ok(isLoopbackHost('127.0.0.1') && isLoopbackHost('localhost') && isLoopbackHost('[::1]') && !isLoopbackHost('0.0.0.0'));
});

const walk = dir => readdirSync(dir).flatMap(f => { const p = `${dir}/${f}`; return statSync(p).isDirectory() ? walk(p) : [p]; });

test('frontend source holds no key-like literals, provider auth headers or secret environment variables', () => {
  const files = walk('client').filter(f => /\.(jsx?|html|css)$/.test(f) && !f.includes('node_modules'));
  assert.ok(files.length >= 4);
  const envNames = new Set();
  for (const f of files) {
    const code = readFileSync(f, 'utf8');
    assert.ok(!/sk-[A-Za-z0-9_-]{10,}/.test(code), `${f} must not contain a key-like literal`);
    assert.ok(!/Authorization|Bearer|process\.env|VITE_CLOUDFLARE|VITE_OPENAI/i.test(code), `${f} must not build provider auth headers or read server env`);
    for (const [, name] of code.matchAll(/import\.meta\.env\.(\w+)/g)) envNames.add(name);
  }
  assert.deepEqual([...envNames], ['VITE_API_URL']); // the only value the browser bundle may read
});

test('secrets stay out of version control and the example env file is empty', () => {
  assert.match(readFileSync('.gitignore', 'utf8'), /^\.env$/m);
  assert.match(readFileSync('.env.example', 'utf8'), /^CLOUDFLARE_API_TOKEN=$/m);
  assert.match(readFileSync('.env.example', 'utf8'), /^CLOUDFLARE_ACCOUNT_ID=$/m);
  assert.match(readFileSync('.env.example', 'utf8'), /^HOST=127\.0\.0\.1$/m);
 
});
