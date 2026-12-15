import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowUp, BookOpen, Check, ChevronRight, Clock, Copy, Download, Ellipsis, FileSearch, FileText, FolderOpen, Menu as MenuIcon, PanelRight, Pencil, Plus, RefreshCw, RotateCw, Search, Settings as Cog, Square, Trash2, UploadCloud, X } from 'lucide-react';
import { Banner, Mark, Menu, Modal, Spinner, Stage, StatusDot } from './ui.jsx';

const BASE = import.meta.env.VITE_API_URL || '';
async function api(url, method = 'GET', data, signal) {
  const r = await fetch(BASE + url, { method, signal, headers: data && { 'Content-Type': 'application/json' }, body: data && JSON.stringify(data) });
  if (r.status === 204) return null;
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(body.error || 'Request failed.');
  return body;
}

const WHY = {
  below_threshold: 'No passage was similar enough to the question. Try different wording, or lower the similarity threshold in Settings.',
  model_unsupported: 'The model read the closest passages and found no answer in them.',
  invalid_citations: 'The model pointed to passages that were not provided, so its answer was discarded.',
  empty_answer: 'The model returned no answer text.'
};
const PROVIDERS = { ollama: 'Ollama (local)', cloudflare: 'Cloudflare Workers AI' };
const typeOf = name => (name.split('.').pop() || '').toUpperCase().slice(0, 4);
// Where a quoted passage comes from: the page for PDFs, otherwise the passage number inside the file.
const where = s => (s.page ? `, page ${s.page}` : s.passage ? `, passage ${s.passage}` : '');
const sizeOf = bytes => (bytes >= 1048576 ? `${(bytes / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.ceil(bytes / 1024))} KB`);

/** Turns "[1]" markers in an answer into buttons that open the matching source. */
function Answer({ text, sources, onCite }) {
  const known = new Set((sources ?? []).filter(s => s.cited !== false).map(s => s.ref));
  return <p className="break-words whitespace-pre-wrap leading-7 text-ink-900">
    {String(text).split(/(\[\d+\])/).map((part, i) => {
      const ref = /^\[(\d+)\]$/.exec(part)?.[1];
      return ref && known.has(+ref)
        ? <button key={i} className="mx-0.5 inline-grid h-5 min-w-5 -translate-y-px cursor-pointer place-items-center rounded-md bg-champagne-200 px-1 align-middle text-xs font-semibold text-bronze-700 transition hover:bg-champagne-300" aria-label={`Show source ${ref}`} onClick={() => onCite(+ref)}>{ref}</button>
        : part;
    })}
  </p>;
}

export default function App() {
  const wide = typeof matchMedia !== 'function' || matchMedia('(min-width: 1024px)').matches;
  const [docs, setDocs] = useState([]), [loaded, setLoaded] = useState(false), [chats, setChats] = useState([]), [chat, setChat] = useState(null);
  const [picked, setPicked] = useState([]), [q, setQ] = useState(''), [find, setFind] = useState('');
  const [note, setNote] = useState(''), [toast, setToast] = useState(''), [busy, setBusy] = useState(false), [uploads, setUploads] = useState([]);
  const [left, setLeft] = useState(wide), [right, setRight] = useState(wide), [settings, setSettings] = useState(null), [health, setHealth] = useState(null);
  const [renaming, setRenaming] = useState(null), [confirming, setConfirming] = useState(null), [openSrc, setOpenSrc] = useState({}), [over, setOver] = useState(false);
  const ctl = useRef(null), end = useRef(null), box = useRef(null), toastTimer = useRef(null);

  const say = useCallback(message => { setToast(message); clearTimeout(toastTimer.current); toastTimer.current = setTimeout(() => setToast(''), 2600); }, []);
  const run = useCallback(async fn => { setNote(''); try { await fn(); } catch (e) { setNote(e.name === 'AbortError' ? 'Stopped.' : e.message); } }, []);
  const loadHealth = useCallback(() => api('/api/health').then(setHealth, () => setHealth({ down: true })), []);
  const [wiping, setWiping] = useState(false), [session, setSession] = useState(null), [lostNotice, setLostNotice] = useState(false);
  const loadDocs = useCallback(() => run(async () => { setDocs(await api('/api/documents')); setLoaded(true); }), [run]);
  const loadChats = useCallback(() => run(async () => setChats(await api('/api/chat/history'))), [run]);
  // The session request goes first so that every later request carries the same private session cookie.
  useEffect(() => {
    let live = true;
    api('/api/session').catch(() => null).then(s => {
      if (!live) return;
      setSession(s); setLostNotice(Boolean(s?.lost));
      loadHealth(); loadDocs(); loadChats();
    });
    return () => { live = false; };
  }, [loadHealth, loadDocs, loadChats]);
  useEffect(() => {
    if (!docs.some(d => d.status === 'processing')) return;
    const t = setTimeout(loadDocs, 700);
    return () => clearTimeout(t);
  }, [docs, loadDocs]);
  useEffect(() => { end.current?.scrollIntoView?.({ block: 'end', behavior: 'smooth' }); }, [chat?.messages?.length, busy]);
  useEffect(() => { if (box.current) { box.current.style.height = 'auto'; box.current.style.height = Math.min(box.current.scrollHeight, 180) + 'px'; } }, [q]);

  const copy = async (text, what) => { try { await navigator.clipboard.writeText(text); say(`${what} copied.`); } catch { setNote('Copying is not available in this browser context.'); } };
  const closeDrawers = () => { if (!wide) { setLeft(false); setRight(false); } };
  const open = id => run(async () => { setChat(await api('/api/chat/' + id)); setOpenSrc({}); closeDrawers(); });
  const fresh = () => { setChat(null); setNote(''); closeDrawers(); box.current?.focus(); };
  const ask = extra => run(async () => {
    setBusy(true); ctl.current = new AbortController();
    try {
      const r = await api('/api/chat', 'POST', { chatId: chat?.id, documentIds: picked, ...extra }, ctl.current.signal);
      setChat(await api('/api/chat/' + r.chatId));
      if (extra.question) setQ('');
      loadChats();
    } finally { setBusy(false); }
  });
  const send = () => { if (q.trim() && !busy) ask({ question: q.trim() }); };

  const upload = files => [...files].forEach(file => {
    const x = new XMLHttpRequest(), key = crypto.randomUUID(), body = new FormData();
    body.append('file', file);
    const patch = value => setUploads(u => u.map(i => i.key === key ? { ...i, value } : i));
    setUploads(u => [...u, { key, name: file.name, value: 0, cancel: () => x.abort() }]);
    x.upload.onprogress = e => patch(e.loaded / e.total);
    x.onloadend = () => {
      setUploads(u => u.filter(i => i.key !== key));
      if (x.status !== 202) {
        let message = 'Upload cancelled or network lost.';
        try { message = JSON.parse(x.responseText).error; } catch { /* no response body */ }
        setNote(`${file.name}: ${message}`);
      } else loadDocs();
    };
    x.open('POST', BASE + '/api/documents/upload'); x.send(body);
  });

  const showSettings = () => run(async () => {
    const [s, h] = await Promise.all([api('/api/settings'), api('/api/health')]);
    setHealth(h);
    setSettings({ ...s, ...h, message: h.providerStatus?.message ?? '' });
  });
  const report = async (fn, ok) => { let message = ok; setSettings(s => ({ ...s, message: '', working: true })); try { await fn(); } catch (e) { message = e.message; } setSettings(s => ({ ...s, message, working: false })); };

  const exportChat = () => {
    if (!chat) return;
    const md = chat.messages.map(m => m.role === 'user' ? `**You:** ${m.content}` : `**Answer:** ${m.content}\n\n${(m.sources ?? []).map(s => `> [${s.ref}] ${s.document}${where(s)}: ${s.excerpt.replace(/\s+/g, ' ')}`).join('\n')}`).join('\n\n');
    const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(new Blob([md], { type: 'text/markdown' })), download: 'conversation.md' });
    a.click(); URL.revokeObjectURL(a.href); say('Conversation exported.');
  };

  const ready = docs.filter(d => d.status === 'ready' && !d.needsReindex);
  const shown = chats.filter(c => c.title.toLowerCase().includes(find.toLowerCase()));
  const suggestions = useMemo(() => ready.length ? [`Summarize ${ready[0].name}`, 'What are the main points?', 'List the important names, dates and numbers.'] : [], [ready]);
  const provider = PROVIDERS[health?.provider] ?? 'AI provider';
  const pill = !health ? null : health.down ? ['bad', 'Server unreachable']
    : health.providerStatus?.reachable === false ? ['bad', `${provider} not running`]
    : health.providerStatus?.missing?.length ? ['warn', 'Model missing']
    : health.provider === 'cloudflare' && !health.configured ? ['bad', 'Cloudflare not configured']
    : ['ok', health.provider ? `${provider} ready` : 'Connected'];

  return (
    <div className="flex h-dvh overflow-hidden bg-ivory-100">
      {!wide && (left || right) && <button className="fixed inset-0 z-30 bg-ink-950/50 animate-fade lg:hidden" aria-label="Close panel" onClick={() => { setLeft(false); setRight(false); }} />}

      <aside inert={!left || undefined} aria-label="Conversations" className={`fixed inset-y-0 left-0 z-40 flex w-[86vw] max-w-80 flex-col bg-ink-900 text-ivory-100 transition-transform duration-200 lg:static lg:z-auto lg:w-72 lg:max-w-none lg:translate-x-0 ${left ? 'translate-x-0' : '-translate-x-full lg:hidden'}`}>
        <div className="flex items-center gap-3 px-4 pt-5 pb-4">
          <Mark className="size-9" />
          <div className="min-w-0"><h1 className="font-serif text-xl leading-tight font-semibold tracking-tight text-ivory-50">Document Q&amp;A</h1><p className="text-xs text-ink-400">Answers drawn from your files</p></div>
          <button className="icon-btn ml-auto text-ink-400 hover:text-ivory-50 lg:hidden" aria-label="Close conversations" onClick={() => setLeft(false)}><X className="size-5" /></button>
        </div>
        <div className="space-y-3 px-3">
          <button className="btn btn-bronze w-full" onClick={fresh}><Plus className="size-4" aria-hidden="true" />New chat</button>
          <label className="relative block"><Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-ink-400" aria-hidden="true" />
            <input className="w-full rounded-lg border border-ink-700 bg-ink-800 py-2 pr-3 pl-9 text-sm text-ivory-100 placeholder:text-ink-400 hover:border-ink-600 focus:border-champagne-400 focus:outline-none" aria-label="Search chats" placeholder="Search chats" value={find} onChange={e => setFind(e.target.value)} /></label>
        </div>
        <nav className="mt-3 min-h-0 flex-1 space-y-0.5 overflow-y-auto px-2 pb-2" aria-label="Chat history">
          {!chats.length && <p className="px-3 py-6 text-center text-sm text-ink-400">Your conversations will appear here.</p>}
          {!!chats.length && !shown.length && <p className="px-3 py-6 text-center text-sm text-ink-400">No chats match your search.</p>}
          {shown.map(c => <div key={c.id} className={`group flex items-center rounded-lg pr-1 transition ${chat?.id === c.id ? 'bg-ink-700' : 'hover:bg-ink-800'}`}>
            {renaming?.id === c.id
              ? <input data-rename className="m-1 min-w-0 flex-1 rounded-md border border-champagne-400 bg-ink-950 px-2 py-1.5 text-sm text-ivory-50 focus:outline-none" aria-label="Chat title" autoFocus maxLength={60} value={renaming.value}
                onChange={e => setRenaming({ ...renaming, value: e.target.value })} onBlur={() => setRenaming(null)}
                onKeyDown={e => {
                  if (e.key === 'Escape') setRenaming(null);
                  if (e.key === 'Enter' && renaming.value.trim()) run(async () => { await api('/api/chat/' + c.id, 'PATCH', { title: renaming.value.trim() }); setRenaming(null); loadChats(); });
                }} />
              : <>
                <button className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 px-3 py-2 text-left text-sm text-ivory-100" aria-current={chat?.id === c.id || undefined} onClick={() => open(c.id)}><span className="truncate">{c.title}</span></button>
                <button className="icon-btn size-7 text-ink-400 opacity-100 hover:text-ivory-50 lg:opacity-0 lg:group-hover:opacity-100 lg:focus-visible:opacity-100" aria-label={'Rename chat ' + c.title} onClick={() => setRenaming({ id: c.id, value: c.title })}><Pencil className="size-3.5" /></button>
                <button className="icon-btn size-7 text-ink-400 opacity-100 hover:text-clay-500 lg:opacity-0 lg:group-hover:opacity-100 lg:focus-visible:opacity-100" aria-label={'Delete chat ' + c.title} onClick={() => run(async () => { await api('/api/chat/' + c.id, 'DELETE'); if (chat?.id === c.id) setChat(null); loadChats(); say('Chat deleted.'); })}><X className="size-4" /></button>
              </>}
          </div>)}
        </nav>
        <div className="space-y-2 border-t border-ink-700 p-3">
          {pill && <button className="flex w-full cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs text-ink-400 hover:bg-ink-800 hover:text-ivory-100" onClick={showSettings} title="Open provider details"><StatusDot tone={pill[0]} /><span className="truncate">{pill[1]}</span></button>}
          <button className="btn btn-dark w-full justify-start" onClick={showSettings}><Cog className="size-4" aria-hidden="true" />Settings</button>
        </div>
      </aside>

      <main className="flex min-w-0 flex-1 flex-col">
        <header className="flex items-center gap-1 border-b border-ivory-300 bg-ivory-50/80 px-2 py-2 backdrop-blur sm:px-4">
          <button className="icon-btn" aria-label="Toggle chat list" aria-expanded={left} onClick={() => { setLeft(!left); if (!wide) setRight(false); }}><MenuIcon className="size-5" /></button>
          <p className="min-w-0 flex-1 truncate px-2 text-sm text-ink-500" aria-live="polite">{picked.length ? `Searching ${picked.length} selected document${picked.length > 1 ? 's' : ''}` : ready.length ? ready.length > 1 ? `Searching all ${ready.length} ready documents` : 'Searching your 1 ready document' : 'No documents ready yet'}</p>
          <Menu label="Conversation options" icon={<Ellipsis className="size-5" />}>
            <button role="menuitem" className="menu-item" disabled={!chat} onClick={exportChat}><Download className="size-4" aria-hidden="true" />Export as Markdown</button>
            <button role="menuitem" className="menu-item" disabled={!chat} onClick={() => copy(chat.messages.map(m => `${m.role === 'user' ? 'You' : 'Answer'}: ${m.content}`).join('\n\n'), 'Conversation')}><Copy className="size-4" aria-hidden="true" />Copy conversation</button>
            <button role="menuitem" className="menu-item" disabled={!picked.length} onClick={() => setPicked([])}><X className="size-4" aria-hidden="true" />Search all documents</button>
          </Menu>
          <button className="icon-btn" aria-label="Toggle documents" aria-expanded={right} onClick={() => { setRight(!right); if (!wide) setLeft(false); }}><PanelRight className="size-5" /></button>
        </header>

        <div className="min-h-0 flex-1 overflow-y-auto" aria-live="polite">
          <div className="mx-auto w-full max-w-3xl space-y-7 px-4 py-8 sm:px-6">
            {lostNotice && <Banner onClose={() => setLostNotice(false)}>Your earlier documents and chats are no longer available because the service restarted or the session expired. Temporary documents can be lost; please upload them again.</Banner>}
            {!chat && <section className="mx-auto max-w-xl pt-6 text-center sm:pt-14 animate-rise">
              <Mark className="mx-auto mb-5 size-12" />
              <h2 className="font-serif text-3xl leading-tight font-semibold tracking-tight text-ink-900 sm:text-4xl">Ask your documents</h2>
              <p className="mx-auto mt-3 max-w-md leading-7 text-ink-500">Add a PDF, Word or text file, then ask a question. Every answer shows the passages it was based on.</p>
              {ready.length
                ? <div className="mt-6 flex flex-wrap justify-center gap-2">{suggestions.map(s => <button key={s} className="btn" onClick={() => { setQ(s); box.current?.focus(); }}>{s}</button>)}</div>
                : <button className="btn btn-primary mt-6" onClick={() => setRight(true)}><UploadCloud className="size-4" aria-hidden="true" />Add a document</button>}
            </section>}

            {chat?.messages.map((m, i) => m.role === 'user'
              ? <article key={i} className="ml-auto w-fit max-w-[88%] rounded-2xl rounded-br-md bg-ink-900 px-4 py-2.5 break-words whitespace-pre-wrap text-ivory-50 animate-rise"><p>{m.content}</p></article>
              : <article key={i} className="flex gap-3 animate-rise">
                <Mark className="mt-0.5 size-7 shrink-0" />
                <div className="min-w-0 flex-1 space-y-3">
                  {m.status === 'insufficient'
                    ? <div className="rounded-xl border border-champagne-300 bg-champagne-100 p-4"><p className="flex items-start gap-2 text-ink-900"><FileSearch className="mt-1 size-4 shrink-0 text-bronze-600" aria-hidden="true" />{m.content}</p>{WHY[m.reason] && <p className="mt-2 pl-6 text-sm text-ink-500">{WHY[m.reason]}</p>}</div>
                    : <Answer text={m.content} sources={m.sources} onCite={ref => setOpenSrc(o => ({ ...o, [`${i}:${ref}`]: true }))} />}
                  {!!m.sources?.length && <div className="space-y-2">
                    <p className="text-sm font-medium text-ink-600">{m.uncited ? 'Retrieved passages (the model did not mark which it used)' : 'Sources'}</p>
                    {m.sources.map(s => <details key={s.ref} open={!!openSrc[`${i}:${s.ref}`]} onToggle={e => { const o = e.currentTarget.open; setOpenSrc(p => p[`${i}:${s.ref}`] === o ? p : { ...p, [`${i}:${s.ref}`]: o }); }} className="group/src rounded-lg border border-ivory-300 border-l-[3px] border-l-bronze-500 bg-ivory-50 open:bg-white">
                      <summary className="flex cursor-pointer list-none items-center gap-2 px-3 py-2 text-sm text-ink-800 [&::-webkit-details-marker]:hidden">
                        <ChevronRight className="size-4 shrink-0 text-ink-400 transition-transform group-open/src:rotate-90" aria-hidden="true" />
                        <span className="min-w-0 flex-1 truncate">[{s.ref}] {s.document}{where(s)}</span>
                      </summary>
                      <div className="space-y-2 border-t border-ivory-200 px-3 py-3"><p className="text-sm leading-6 break-words whitespace-pre-wrap text-ink-700">{s.excerpt}</p><button className="btn min-h-8 px-2.5 text-xs" onClick={() => copy(s.excerpt, 'Excerpt')}><Copy className="size-3.5" aria-hidden="true" />Copy excerpt</button></div>
                    </details>)}
                  </div>}
                  <div className="flex flex-wrap items-center gap-1 text-xs text-ink-400">
                    <button className="btn btn-ghost min-h-8 px-2 text-xs text-ink-500" onClick={() => copy(m.content, 'Answer')}><Copy className="size-3.5" aria-hidden="true" />Copy answer</button>
                    {i === chat.messages.length - 1 && <button className="btn btn-ghost min-h-8 px-2 text-xs text-ink-500" disabled={busy} onClick={() => ask({ regenerate: true })}><RotateCw className="size-3.5" aria-hidden="true" />Regenerate</button>}
                    <time className="ml-1" dateTime={new Date(m.time).toISOString?.()}>{new Date(m.time).toLocaleString()}</time>
                  </div>
                </div>
              </article>)}

            {busy && <div className="flex items-center gap-3 text-sm text-ink-500 animate-fade" role="status"><Mark className="size-7" /><span>Searching your documents and writing an answer</span><span className="flex gap-1" aria-hidden="true">{[0, 1, 2].map(n => <i key={n} className="size-1.5 rounded-full bg-bronze-500 animate-dots" style={{ animationDelay: `${n * 160}ms` }} />)}</span></div>}
            <div ref={end} />
          </div>
        </div>

        <div className="border-t border-ivory-300 bg-ivory-50 px-3 pt-3 pb-[max(.75rem,env(safe-area-inset-bottom))] sm:px-6">
          <div className="mx-auto w-full max-w-3xl space-y-2">
            {note && <Banner onClose={() => setNote('')}>{note}</Banner>}
            {toast && <p role="status" className="flex items-center gap-2 text-sm text-sage-600 animate-rise"><Check className="size-4" aria-hidden="true" />{toast}</p>}
            <div className="flex items-end gap-2 rounded-2xl border border-ivory-300 bg-white p-2 shadow-sm transition focus-within:border-bronze-500 focus-within:ring-2 focus-within:ring-champagne-300/70">
              <textarea ref={box} className="max-h-44 min-h-10 min-w-0 flex-1 resize-none bg-transparent px-2 py-2 text-ink-900 placeholder:text-ink-400 focus:outline-none" rows="1" aria-label="Question" placeholder="Ask about your documents" value={q} onChange={e => setQ(e.target.value)}
                onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); send(); } }} />
              {busy
                ? <button className="btn btn-danger" onClick={() => ctl.current.abort()}><Square className="size-3.5 fill-current" aria-hidden="true" />Stop</button>
                : <button className="btn btn-primary" disabled={!q.trim()} onClick={send}><ArrowUp className="size-4" aria-hidden="true" />Send</button>}
            </div>
            <p className="hidden text-xs text-ink-400 sm:block">Enter sends your question. Shift+Enter adds a new line. Answers come only from the documents you select.</p>
          </div>
        </div>
      </main>

      <aside inert={!right || undefined} aria-label="Documents" className={`fixed inset-y-0 right-0 z-40 flex w-[92vw] max-w-96 flex-col border-l border-ivory-300 bg-ivory-50 transition-transform duration-200 lg:static lg:z-auto lg:w-96 lg:max-w-none lg:translate-x-0 ${right ? 'translate-x-0' : 'translate-x-full lg:hidden'}`}>
        <div className="flex items-center gap-2 px-4 pt-5 pb-3">
          <FolderOpen className="size-5 text-bronze-600" aria-hidden="true" />
          <h2 className="font-serif text-xl font-semibold text-ink-900">Documents</h2>
          {!!ready.length && <div className="ml-auto flex gap-1 text-sm"><button className="btn btn-ghost min-h-8 px-2 text-xs" onClick={() => setPicked(ready.map(d => d.id))}>Select all</button><button className="btn btn-ghost min-h-8 px-2 text-xs" disabled={!picked.length} onClick={() => setPicked([])}>Clear</button></div>}
          <button className={`icon-btn ${ready.length ? '' : 'ml-auto'} lg:hidden`} aria-label="Close documents" onClick={() => setRight(false)}><X className="size-5" /></button>
        </div>
        <div className="space-y-3 overflow-y-auto px-3 pb-4">
          <label className={`flex cursor-pointer flex-col items-center gap-1.5 rounded-xl border-2 border-dashed px-4 py-5 text-center text-sm transition ${over ? 'border-bronze-500 bg-champagne-100' : 'border-ivory-300 bg-white hover:border-champagne-400'}`}
            onDragOver={e => { e.preventDefault(); setOver(true); }} onDragLeave={() => setOver(false)} onDrop={e => { e.preventDefault(); setOver(false); upload(e.dataTransfer.files); }}>
            <UploadCloud className="size-6 text-bronze-600" aria-hidden="true" />
            <span className="font-medium text-ink-800">Drop files here or browse</span>
            <span className="text-xs text-ink-400">PDF, DOCX or TXT</span>
            <input type="file" aria-label="Upload files" accept=".pdf,.docx,.txt" multiple className="sr-only" onChange={e => { upload(e.target.files); e.target.value = ''; }} />
          </label>
          {uploads.map(u => <div key={u.key} className="space-y-1.5 rounded-xl border border-ivory-300 bg-white p-3 animate-rise">
            <p className="truncate text-sm text-ink-800" title={u.name}>{u.name}</p>
            <progress className="w-full" value={u.value} />
            <div className="flex items-center justify-between text-xs text-ink-500"><span role="status">Uploading {Math.round(u.value * 100)}%</span><button className="btn btn-ghost min-h-7 px-2 text-xs" onClick={u.cancel}>Cancel upload</button></div>
          </div>)}
          <p className="flex items-start gap-2 rounded-xl border border-champagne-300 bg-champagne-100 px-3 py-2 text-xs leading-5 text-ink-700" data-testid="temporary-notice"><Clock className="mt-0.5 size-3.5 shrink-0 text-bronze-600" aria-hidden="true" /><span><strong className="font-semibold">Temporary storage.</strong> Your documents are private to this browser and are kept only temporarily. They can be lost when the service restarts or goes to sleep{session?.ttlHours ? `, and are deleted after ${session.ttlHours >= 48 ? `${Math.round(session.ttlHours / 24)} days` : `${session.ttlHours} hours`} of inactivity` : ''}. Do not rely on them as permanent storage.</span></p>
          {!loaded && <div className="space-y-2" aria-hidden="true">{[0, 1].map(n => <div key={n} className="h-16 rounded-xl bg-ivory-200 motion-safe:animate-pulse" />)}</div>}
          {loaded && !docs.length && <p className="px-2 py-6 text-center text-sm text-ink-400">No documents yet.</p>}
          {docs.map(d => <div key={d.id} className={`flex items-start gap-3 rounded-xl border p-3 transition animate-rise ${picked.includes(d.id) ? 'border-bronze-500 bg-champagne-100' : 'border-ivory-300 bg-white hover:border-champagne-400'}`}>
            <input type="checkbox" className="mt-1 size-4 shrink-0 cursor-pointer accent-bronze-600 disabled:cursor-not-allowed" aria-label={'Select ' + d.name} disabled={d.status !== 'ready' || !!d.needsReindex} checked={picked.includes(d.id)} onChange={e => setPicked(p => e.target.checked ? [...p, d.id] : p.filter(i => i !== d.id))} />
            <div className="min-w-0 flex-1 space-y-1">
              <p className="flex items-start gap-2 text-sm font-medium text-ink-900"><FileText className="mt-0.5 size-4 shrink-0 text-ink-400" aria-hidden="true" /><span className="min-w-0 break-words">{d.name}</span></p>
              <p className="flex flex-wrap items-center gap-1.5 text-xs text-ink-500"><span className="tag">{typeOf(d.name)}</span>{sizeOf(d.size)}, {new Date(d.uploaded).toLocaleDateString()}</p>
              <div className="text-xs"><Stage doc={d} /></div>
              {d.needsReindex && <div className="space-y-1.5 rounded-lg bg-champagne-100 p-2 text-xs text-ink-700"><p>Indexed with a different embedding model. Re-index it before asking questions.</p><button className="btn min-h-7 px-2 text-xs" onClick={() => run(async () => { await api(`/api/documents/${d.id}/reindex`, 'POST'); loadDocs(); })}><RefreshCw className="size-3.5" aria-hidden="true" />Re-index</button></div>}
              {d.reindexError && <p className="text-xs text-clay-500">Re-index failed: {d.reindexError}</p>}
            </div>
            <button className="icon-btn size-8 text-ink-400 hover:text-clay-500" aria-label={'Delete ' + d.name} onClick={() => setConfirming(d)}><Trash2 className="size-4" /></button>
          </div>)}
          {!!docs.length && <p className="flex items-start gap-2 px-1 text-xs text-ink-400"><BookOpen className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />Tick documents to limit a question to them. With none ticked, every ready document is searched.</p>}
        </div>
      </aside>

      {confirming && <Modal label="Delete document" onClose={() => setConfirming(null)}>
        <h2 className="font-serif text-xl font-semibold text-ink-900">Delete this document?</h2>
        <p className="mt-2 text-sm leading-6 text-ink-600"><strong className="font-medium break-words text-ink-900">{confirming.name}</strong> and its search index will be removed. Earlier answers keep their quoted passages.</p>
        <div className="mt-5 flex justify-end gap-2">
          <button className="btn" data-autofocus onClick={() => setConfirming(null)}>Keep document</button>
          <button className="btn btn-danger" onClick={() => run(async () => { const d = confirming; setConfirming(null); await api('/api/documents/' + d.id, 'DELETE'); setPicked(p => p.filter(i => i !== d.id)); loadDocs(); say('Document deleted.'); })}>Delete document</button>
        </div>
      </Modal>}

      {wiping && <Modal label="Delete my data" onClose={() => setWiping(false)}>
        <h2 className="font-serif text-xl font-semibold text-ink-900">Delete all your data?</h2>
        <p className="mt-2 text-sm leading-6 text-ink-600">Every document, search index and conversation stored for this browser will be removed from the server. This cannot be undone.</p>
        <div className="mt-5 flex justify-end gap-2">
          <button className="btn" data-autofocus onClick={() => setWiping(false)}>Keep my data</button>
          <button className="btn btn-danger" onClick={() => run(async () => { setWiping(false); await api('/api/session', 'DELETE'); setSettings(null); setChat(null); setPicked([]); setDocs([]); setChats([]); say('Your data was deleted.'); await api('/api/session'); loadDocs(); })}>Delete everything</button>
        </div>
      </Modal>}

      {settings && <Modal label="Settings" wide onClose={() => setSettings(null)}>
        <div className="flex items-start justify-between gap-3"><div><h2 className="font-serif text-xl font-semibold text-ink-900">Settings and provider</h2><p className="mt-0.5 text-sm text-ink-500">Retrieval controls apply to your next question.</p></div><button className="icon-btn -mt-1 -mr-1" aria-label="Close settings" onClick={() => setSettings(null)}><X className="size-5" /></button></div>
        <dl className="mt-4 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 rounded-xl bg-ivory-100 p-3 text-sm">
          {[['Provider', PROVIDERS[settings.provider] ?? 'Not reported'], ['Answer model', settings.chatModel], ['Embeddings', settings.embeddingModel], ['Vector search', settings.vectorStore], ['Chunking', settings.chunkSize ? `${settings.chunkSize} characters, ${settings.chunkOverlap} overlap` : undefined]].map(([k, v]) => v && <div key={k} className="contents"><dt className="text-ink-500">{k}</dt><dd className="min-w-0 font-medium break-words text-ink-900">{v}</dd></div>)}
        </dl>
        <div className="mt-4 space-y-4">
          <label className="block text-sm font-medium text-ink-800"><span className="flex justify-between">Passages per question (Top-K)<span className="text-bronze-700">{settings.topK}</span></span>
            <input className="mt-2 w-full accent-bronze-600" type="range" min="1" max="10" step="1" value={settings.topK} onChange={e => setSettings({ ...settings, topK: Number(e.target.value) })} /></label>
          <label className="block text-sm font-medium text-ink-800"><span className="flex justify-between">Similarity threshold<span className="text-bronze-700">{Number(settings.minScore).toFixed(2)}</span></span>
            <input className="mt-2 w-full accent-bronze-600" type="range" min="0" max="1" step="0.05" value={settings.minScore} onChange={e => setSettings({ ...settings, minScore: Number(e.target.value) })} />
            <span className="mt-1 block text-xs font-normal text-ink-500">Lower finds more passages, higher is stricter.</span></label>
        </div>
        <p role="status" className="mt-4 flex min-h-5 items-center gap-2 text-sm text-ink-600">{settings.working && <Spinner />}{settings.message}</p>
        <p className="mt-1 text-xs text-ink-400">The provider (Ollama locally, Cloudflare Workers AI when hosted) is chosen by AI_PROVIDER on the server. Credentials never reach the browser. Your documents are temporary and private to this browser.</p>
        <div className="mt-5 flex flex-wrap justify-end gap-2">
          {settings.canTest && <button className="btn" disabled={settings.working} onClick={() => report(() => api('/api/health/check', 'POST'), 'Connection works.')}>Test connection</button>}
          <button className="btn" disabled={settings.working} onClick={() => setWiping(true)}><Trash2 className="size-4" aria-hidden="true" />Delete my data</button>
          <button className="btn btn-primary" disabled={settings.working} onClick={() => report(() => api('/api/settings', 'PATCH', { topK: settings.topK, minScore: settings.minScore }), 'Saved.')}>Save</button>
          <button className="btn" onClick={() => setSettings(null)}>Close</button>
        </div>
      </Modal>}
    </div>
  );
}
