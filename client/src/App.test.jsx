// @vitest-environment jsdom
// UI tests with a STUBBED backend.
import { test, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, act, within, waitFor } from '@testing-library/react';
import App from './App.jsx';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

test('lists, searches, opens sources, saves settings, shows errors', async () => {
  const data = {
    '/api/documents': [{ id: 'd', name: 'a.txt', size: 5, uploaded: 0, status: 'ready' }],
    '/api/chat/history': [{ id: 'c', title: 'Cats' }],
    '/api/chat/c': { id: 'c', messages: [{ role: 'assistant', content: 'Answer', time: 0, sources: [{ ref: 1, document: 'a.txt', excerpt: 'proof' }] }] },
    '/api/settings': { topK: 5, minScore: 0.25 }, '/api/health': {}
  };
  vi.stubGlobal('fetch', async (url, o) => url === '/api/chat' ? new Response('{"error":"Provider down"}', { status: 502 }) : Response.json(o.method === 'PATCH' ? {} : data[url]));
  render(<App />);
  fireEvent.click(await screen.findByText('Cats'));
  expect(await screen.findByText('proof')).toBeTruthy();
  fireEvent.change(screen.getByLabelText('Search chats'), { target: { value: 'zzz' } });
  expect(screen.queryByText('Cats')).toBeNull();
  fireEvent.change(screen.getByLabelText('Question'), { target: { value: 'hi' } });
  fireEvent.click(screen.getByText('Send'));
  expect(await screen.findByText('Provider down')).toBeTruthy();
  fireEvent.click(screen.getByText('Settings'));
  fireEvent.click(await screen.findByText('Save'));
  expect(await screen.findByText('Saved.')).toBeTruthy();
});

const doc = (over = {}) => ({ id: 'd', name: 'a.txt', size: 5, uploaded: 0, status: 'ready', ...over });
const stubApi = documents => vi.stubGlobal('fetch', async url => Response.json(url === '/api/documents' ? (typeof documents === 'function' ? documents() : documents) : url === '/api/chat/history' ? [] : {}));

test('shows each real processing stage reported by the server, and failures with their stage', async () => {
  stubApi([
    doc({ id: '1', name: 'one.pdf', status: 'processing', stage: 'extracting' }),
    doc({ id: '2', name: 'two.pdf', status: 'processing', stage: 'chunking' }),
    doc({ id: '3', name: 'three.pdf', status: 'processing', stage: 'embedding' }),
    doc({ id: '4', name: 'four.pdf', status: 'processing', stage: 'indexing' }),
    doc({ id: '5', name: 'five.pdf', status: 'ready', stage: 'completed' }),
    doc({ id: '6', name: 'six.pdf', status: 'failed', stage: 'failed', failedStage: 'embedding', error: 'Cloudflare Workers AI request failed (HTTP 500, code 9999).' }),
    doc({ id: '7', name: 'old.txt' }) // saved by an older version: no stage field
  ]);
  render(<App />);
  expect(await screen.findByText('Extracting…')).toBeTruthy();
  for (const text of ['Chunking…', 'Embedding…', 'Indexing…']) expect(screen.getByText(text)).toBeTruthy();
  expect(screen.getAllByText('Completed')).toHaveLength(2); // five.pdf and the legacy ready document
  expect(screen.getByText('Failed').parentElement.textContent).toBe('Failed at Embedding: Cloudflare Workers AI request failed (HTTP 500, code 9999).');
  // the progress bar position follows the stage
  const bar = name => screen.getByLabelText(name + ' progress').getAttribute('value');
  expect([bar('one.pdf'), bar('two.pdf'), bar('three.pdf'), bar('four.pdf'), bar('five.pdf')]).toEqual(['1', '2', '3', '4', '5']);
  // only completed documents can be selected for questions
  expect(screen.getByLabelText('Select five.pdf').disabled).toBe(false);
  expect(screen.getByLabelText('Select three.pdf').disabled).toBe(true);
  expect(screen.getByLabelText('Select six.pdf').disabled).toBe(true);
});

test('keeps polling while a document is processing and follows the server to Completed', async () => {
  const replies = [[doc({ status: 'processing', stage: 'embedding' })], [doc({ status: 'ready', stage: 'completed' })]];
  let calls = 0;
  stubApi(() => replies[Math.min(calls++, replies.length - 1)]);
  render(<App />);
  expect(await screen.findByText('Embedding…')).toBeTruthy();
  expect(await screen.findByText('Completed', {}, { timeout: 3000 })).toBeTruthy();
  expect(calls).toBeGreaterThanOrEqual(2);
});

test('shows real upload progress as "Uploading" from the browser upload events', async () => {
  class FakeXHR { constructor() { FakeXHR.last = this; this.upload = {}; } open() {} send() {} abort() {} }
  stubApi([]);
  vi.stubGlobal('XMLHttpRequest', FakeXHR);
  render(<App />);
  await screen.findByText('No documents yet.');
  fireEvent.change(screen.getByLabelText('Upload files'), { target: { files: [new File(['hello'], 'a.txt')] } });
  act(() => FakeXHR.last.upload.onprogress({ loaded: 5, total: 10 }));
  expect(screen.getByText('Uploading 50%')).toBeTruthy();
  act(() => FakeXHR.last.upload.onprogress({ loaded: 10, total: 10 }));
  expect(screen.getByText('Uploading 100%')).toBeTruthy();
  FakeXHR.last.status = 202;
  act(() => FakeXHR.last.onloadend());
  expect(screen.queryByText(/Uploading/)).toBeNull(); // upload finished; the server now reports the later stages
});

test('a rejected upload shows the server message', async () => {
  class FakeXHR { constructor() { FakeXHR.last = this; this.upload = {}; } open() {} send() {} abort() {} }
  stubApi([]);
  vi.stubGlobal('XMLHttpRequest', FakeXHR);
  render(<App />);
  await screen.findByText('No documents yet.');
  fireEvent.change(screen.getByLabelText('Upload files'), { target: { files: [new File(['x'], 'setup.exe')] } });
  Object.assign(FakeXHR.last, { status: 415, responseText: '{"error":"Upload a PDF, DOCX or TXT file."}' });
  act(() => FakeXHR.last.onloadend());
  expect(within(await screen.findByRole('alert')).getByText(/setup\.exe: Upload a PDF, DOCX or TXT file\./)).toBeTruthy();
});

// ---- premium redesign: citation chips, "why" hints, re-index, delete confirmation, provider status ----
const stub = (base, calls = []) => { const routes = { '/api/documents': [], '/api/chat/history': [], '/api/health': {}, ...base }; vi.stubGlobal('fetch', async (url, o = {}) => {
  calls.push([o.method ?? 'GET', url]);
  const hit = routes[`${o.method ?? 'GET'} ${url}`] ?? routes[url];
  return hit instanceof Response ? hit : Response.json(typeof hit === 'function' ? hit(o) : hit ?? {});
}); };
const answered = { id: 'c', messages: [
  { role: 'user', content: 'phone?', time: 0 },
  { role: 'assistant', content: 'It is 555 [1] and unknown [9].', status: 'answered', time: 0, sources: [{ ref: 1, document: 'a.txt', page: 2, excerpt: 'call 555', cited: true }] },
  { role: 'assistant', content: 'The selected documents do not contain enough information to answer this.', status: 'insufficient', reason: 'below_threshold', time: 0, sources: [] },
  { role: 'assistant', content: 'Maybe.', status: 'answered', uncited: true, time: 0, sources: [{ ref: 1, document: 'a.txt', excerpt: 'loose passage', cited: false }] }
] };

test('citation markers open their source; unknown markers stay plain text; unanswerable and uncited replies explain themselves', async () => {
  stub({ '/api/documents': [doc()], '/api/chat/history': [{ id: 'c', title: 'T' }], '/api/chat/c': answered });
  render(<App />);
  fireEvent.click(await screen.findByText('T'));
  const chip = await screen.findByRole('button', { name: 'Show source 1' });
  const details = screen.getByText('call 555').closest('details');
  expect(details.open).toBe(false);
  fireEvent.click(chip);
  expect(details.open).toBe(true);
  expect(screen.queryByRole('button', { name: 'Show source 9' })).toBeNull(); // [9] was never retrieved
  expect(screen.getByText(/No passage was similar enough/)).toBeTruthy();
  expect(screen.getByText(/did not mark which it used/)).toBeTruthy();
  expect(screen.getByText('[1] a.txt, page 2')).toBeTruthy();
});
test('only the newest answer can be regenerated, and doing so calls the API', async () => {
  const calls = [];
  stub({ '/api/documents': [doc()], '/api/chat/history': [{ id: 'c', title: 'T' }], '/api/chat/c': answered, 'POST /api/chat': { chatId: 'c' } }, calls);
  render(<App />);
  fireEvent.click(await screen.findByText('T'));
  expect((await screen.findAllByRole('button', { name: /Regenerate/ })).length).toBe(1);
  fireEvent.click(screen.getByRole('button', { name: /Regenerate/ }));
  await act(async () => {});
  expect(calls.some(([m, u]) => m === 'POST' && u === '/api/chat')).toBe(true);
});
test('a document indexed with another embedding model cannot be selected and offers re-indexing', async () => {
  const calls = [];
  stub({ '/api/documents': [doc({ needsReindex: true })], 'POST /api/documents/d/reindex': new Response('{}', { status: 202 }) }, calls);
  render(<App />);
  expect((await screen.findByLabelText('Select a.txt')).disabled).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: /Re-index/ }));
  await act(async () => {});
  expect(calls).toContainEqual(['POST', '/api/documents/d/reindex']);
});
test('deleting a document asks first; Escape cancels and Delete confirms', async () => {
  const calls = [];
  stub({ '/api/documents': [doc()], 'DELETE /api/documents/d': new Response(null, { status: 204 }) }, calls);
  render(<App />);
  fireEvent.click(await screen.findByLabelText('Delete a.txt'));
  const dialog = await screen.findByRole('dialog');
  fireEvent.keyDown(dialog, { key: 'Escape' });
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(calls.some(([m]) => m === 'DELETE')).toBe(false);
  fireEvent.click(screen.getByLabelText('Delete a.txt'));
  fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Delete document' }));
  await act(async () => {});
  expect(calls).toContainEqual(['DELETE', '/api/documents/d']);
});
test('provider status is shown, and Ollama problems are reported in plain words', async () => {
  stub({ '/api/documents': [], '/api/health': { provider: 'ollama', configured: true, providerStatus: { reachable: false, message: 'Could not connect to Ollama.' } } });
  render(<App />);
  expect(await screen.findByText('Ollama (local) not running')).toBeTruthy();
});
test('rename and delete chat use inline editing, not browser pop-ups', async () => {
  const calls = [];
  stub({ '/api/documents': [], '/api/chat/history': [{ id: 'c', title: 'Old' }], 'PATCH /api/chat/c': {}, 'DELETE /api/chat/c': new Response(null, { status: 204 }) }, calls);
  render(<App />);
  fireEvent.click(await screen.findByLabelText('Rename chat Old'));
  const input = screen.getByLabelText('Chat title');
  fireEvent.change(input, { target: { value: 'New name' } });
  fireEvent.keyDown(input, { key: 'Enter' });
  await act(async () => {});
  expect(calls).toContainEqual(['PATCH', '/api/chat/c']);
  fireEvent.click(await screen.findByLabelText('Delete chat Old'));
  await act(async () => {});
  expect(calls).toContainEqual(['DELETE', '/api/chat/c']);
});

// ---- hosted demo: temporary storage, session loss, citations without pages, Cloudflare status, delete my data ----
test('always tells the visitor that documents are temporary, and mentions the inactivity period', async () => {
  stub({ '/api/session': { lost: false, ephemeral: true, ttlHours: 12 } });
  render(<App />);
  const notice = await screen.findByTestId('temporary-notice');
  expect(notice.textContent).toMatch(/Temporary storage/);
  expect(notice.textContent).toMatch(/lost when the service restarts or goes to sleep/);
  await waitFor(() => expect(notice.textContent).toMatch(/12 hours of inactivity/)); // the period arrives with the session response
  expect(notice.textContent).not.toMatch(/permanent(ly)? (stored|saved)/i);
  expect(screen.queryByText(/no longer available because the service restarted/)).toBeNull();
});
test('explains when the earlier session was lost after a restart', async () => {
  stub({ '/api/session': { lost: true, ephemeral: true, ttlHours: 12 } });
  render(<App />);
  expect(await screen.findByText(/no longer available because the service restarted or the session expired/)).toBeTruthy();
});
test('the session is requested before anything else so every request shares one cookie', async () => {
  const calls = [];
  stub({ '/api/session': { lost: false, ttlHours: 12 } }, calls);
  render(<App />);
  await screen.findByTestId('temporary-notice');
  await act(async () => {});
  expect(calls[0]).toEqual(['GET', '/api/session']);
  expect(calls.slice(1).map(c => c[1])).toEqual(expect.arrayContaining(['/api/health', '/api/documents', '/api/chat/history']));
});
test('sources without a page show their passage number', async () => {
  stub({ '/api/documents': [doc()], '/api/chat/history': [{ id: 'c', title: 'T' }], '/api/chat/c': { id: 'c', messages: [
    { role: 'user', content: 'q', time: 0 },
    { role: 'assistant', content: 'A [1]', status: 'answered', time: 0, sources: [{ ref: 1, document: 'notes.docx', page: null, passage: 4, excerpt: 'text', cited: true }] }] } });
  render(<App />);
  fireEvent.click(await screen.findByText('T'));
  expect(await screen.findByText('[1] notes.docx, passage 4')).toBeTruthy();
});
test('Cloudflare provider status, and no "Test connection" button when hosted', async () => {
  stub({ '/api/health': { provider: 'cloudflare', configured: true, chatModel: '@cf/ibm-granite/granite-4.0-h-micro', embeddingModel: '@cf/baai/bge-small-en-v1.5', hosted: true, canTest: false, providerStatus: { reachable: null, message: 'ok' } }, '/api/settings': { topK: 5, minScore: 0.25 } });
  render(<App />);
  expect(await screen.findByText('Cloudflare Workers AI ready')).toBeTruthy();
  fireEvent.click(screen.getByText('Settings'));
  expect(await screen.findByText('@cf/baai/bge-small-en-v1.5')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Test connection' })).toBeNull();
});
test('a Cloudflare server without credentials says so', async () => {
  stub({ '/api/health': { provider: 'cloudflare', configured: false, providerStatus: { reachable: null, message: 'Configuration required' } } });
  render(<App />);
  expect(await screen.findByText('Cloudflare not configured')).toBeTruthy();
});
test('"Delete my data" asks first, then deletes the session and empties the screen', async () => {
  const calls = [];
  stub({ '/api/documents': [doc()], '/api/settings': { topK: 5, minScore: 0.25 }, '/api/health': { provider: 'ollama', canTest: true, configured: true }, 'DELETE /api/session': new Response(null, { status: 204 }) }, calls);
  render(<App />);
  await screen.findByLabelText('Select a.txt');
  fireEvent.click(screen.getByText('Settings'));
  fireEvent.click(await screen.findByRole('button', { name: /Delete my data/ }));
  const dialog = await screen.findByRole('dialog', { name: 'Delete my data' });
  fireEvent.click(within(dialog).getByRole('button', { name: 'Keep my data' }));
  expect(calls.some(([m]) => m === 'DELETE')).toBe(false);
  fireEvent.click(await screen.findByRole('button', { name: /Delete my data/ }));
  fireEvent.click(within(await screen.findByRole('dialog', { name: 'Delete my data' })).getByRole('button', { name: 'Delete everything' }));
  await act(async () => {});
  expect(calls).toContainEqual(['DELETE', '/api/session']);
});
