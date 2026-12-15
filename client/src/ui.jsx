import { useEffect, useId, useRef, useState } from 'react';
import { Check, CircleAlert, Loader2 } from 'lucide-react';

/** Brand mark: a folded page with a bronze index tab. */
export function Mark({ className = 'size-8' }) {
  return <svg viewBox="0 0 32 32" className={className} aria-hidden="true">
    <rect width="32" height="32" rx="9" fill="#2a2823" />
    <rect x=".75" y=".75" width="30.5" height="30.5" rx="8.25" fill="none" stroke="#c6aa72" strokeOpacity=".45" strokeWidth="1.5" />
    <path d="M10 7.5h8.2L22.5 12v12.5h-12.5z" fill="#f7f3ea" />
    <path d="M18.2 7.5V12h4.3z" fill="#c6aa72" />
    <path d="M13 16.5h6.5M13 19.5h6.5M13 22h3.5" stroke="#86602f" strokeWidth="1.4" strokeLinecap="round" />
  </svg>;
}

/** Accessible modal: Escape and the backdrop close it, focus moves inside and returns afterwards, Tab stays inside. */
export function Modal({ label, onClose, children, wide }) {
  const box = useRef(null);
  useEffect(() => {
    const before = document.activeElement;
    const first = box.current?.querySelector('[data-autofocus]') ?? box.current?.querySelector('button, input, select, textarea');
    first?.focus();
    return () => before?.focus?.();
  }, []);
  const keys = e => {
    if (e.key === 'Escape') { e.stopPropagation(); onClose(); }
    if (e.key !== 'Tab') return;
    const items = [...box.current.querySelectorAll('button:not(:disabled), input:not(:disabled), select, textarea, a[href]')];
    if (!items.length) return;
    const [a, z] = [items[0], items.at(-1)];
    if (e.shiftKey && document.activeElement === a) { e.preventDefault(); z.focus(); }
    else if (!e.shiftKey && document.activeElement === z) { e.preventDefault(); a.focus(); }
  };
  return <div className="fixed inset-0 z-50 grid place-items-center overflow-y-auto bg-ink-950/60 p-4 backdrop-blur-[2px] animate-fade" onMouseDown={e => { if (e.target === e.currentTarget) onClose(); }}>
    <div ref={box} role="dialog" aria-modal="true" aria-label={label} onKeyDown={keys}
      className={`w-full ${wide ? 'max-w-lg' : 'max-w-sm'} rounded-2xl border border-ivory-300 bg-ivory-50 p-5 shadow-[0_24px_60px_-20px_rgba(19,18,16,.55)] animate-pop`}>
      {children}
    </div>
  </div>;
}

/** A small dropdown menu: opens on click, closes on Escape, outside click or choosing an item; arrow keys move between items. */
export function Menu({ label, icon, children, align = 'right' }) {
  const [open, setOpen] = useState(false);
  const root = useRef(null), id = useId();
  useEffect(() => {
    if (!open) return;
    const away = e => { if (!root.current?.contains(e.target)) setOpen(false); };
    document.addEventListener('mousedown', away);
    return () => document.removeEventListener('mousedown', away);
  }, [open]);
  const keys = e => {
    if (e.key === 'Escape') { setOpen(false); root.current.querySelector('button').focus(); }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const items = [...root.current.querySelectorAll('[role="menuitem"]:not(:disabled)')], at = items.indexOf(document.activeElement);
      items[(at + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length]?.focus();
    }
  };
  return <div ref={root} className="relative" onKeyDown={keys}>
    <button className="icon-btn" aria-label={label} aria-haspopup="menu" aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)}>{icon}</button>
    {open && <div id={id} role="menu" onClick={() => setOpen(false)} className={`absolute z-30 mt-1 w-56 rounded-xl border border-ivory-300 bg-ivory-50 p-1 shadow-lg animate-pop ${align === 'right' ? 'right-0' : 'left-0'}`}>{children}</div>}
  </div>;
}

export const StatusDot = ({ tone }) => <span aria-hidden="true" className={`size-2 shrink-0 rounded-full ${{ ok: 'bg-sage-600', warn: 'bg-champagne-400', bad: 'bg-clay-500', idle: 'bg-ink-400' }[tone]}`} />;

export const Spinner = ({ className = 'size-4' }) => <Loader2 className={`${className} animate-spin`} aria-hidden="true" />;

// "Uploading" is measured in the browser (real upload progress). Every other stage is reported by the server.
export const STEPS = ['uploading', 'extracting', 'chunking', 'embedding', 'indexing', 'completed'];
export const LABELS = { uploading: 'Uploading', extracting: 'Extracting', chunking: 'Chunking', embedding: 'Embedding', indexing: 'Indexing', completed: 'Completed', failed: 'Failed' };
// Documents saved by an older version have no `stage`, so fall back to their status.
export const stageOf = d => d.stage || (d.status === 'ready' ? 'completed' : d.status === 'failed' ? 'failed' : 'extracting');

export function Stage({ doc }) {
  const stage = stageOf(doc);
  if (stage === 'failed') return <span role="status" className="text-clay-500"><strong>Failed</strong>{doc.failedStage ? ` at ${LABELS[doc.failedStage]}` : ''}: {doc.error}</span>;
  return <span role="status" className={`flex items-center gap-2 ${stage === 'completed' ? 'text-sage-600' : 'text-ink-500'}`}>
    {stage === 'completed' && <Check className="size-3.5" aria-hidden="true" />}
    <progress className="h-1 w-16" max={STEPS.length - 1} value={STEPS.indexOf(stage)} aria-label={`${doc.name} progress`} />
    {LABELS[stage]}{stage === 'completed' ? '' : '…'}
  </span>;
}

export const Banner = ({ children, onClose }) => <div role="alert" className="flex items-start gap-2 rounded-xl border border-clay-500/30 bg-clay-100 px-3 py-2 text-sm text-[#7a3226] animate-rise">
  <CircleAlert className="mt-0.5 size-4 shrink-0" aria-hidden="true" /><p className="min-w-0 flex-1">{children}</p>
  <button className="-m-1 rounded p-1 hover:bg-clay-500/10" aria-label="Dismiss message" onClick={onClose}>×</button>
</div>;
