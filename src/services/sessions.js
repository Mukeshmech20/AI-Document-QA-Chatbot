import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import { fail } from '../errors.js';

export const COOKIE = 'docqa_sid';
const ID = /^[a-f0-9]{48}$/;

/**
 * Anonymous per-browser sessions. Every visitor gets an unguessable random id in a signed, HttpOnly cookie and owns a
 * private folder (SQLite + FAISS) under DATA_DIR/sessions/<id>. A request can only ever reach the folder named by
 * its own verified cookie, so one visitor can never read, search or delete another visitor's documents.
 *
 *  - ids are 192 random bits, accepted only with a valid HMAC signature and a strict hex format (no path traversal possible)
 *  - idle sessions are closed (memory), expired sessions are deleted (disk), the number of sessions is capped
 *  - storage is temporary by design: a restart on an ephemeral disk simply starts that visitor with an empty session
 */
export function createSessionManager({ dir, env = process.env, build }) {
  const root = resolve(dir, 'sessions');
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const ttlMs = (+env.SESSION_TTL_HOURS || 168) * 3600e3;
  const idleMs = (+env.SESSION_IDLE_MINUTES || 15) * 60e3;
  const maxSessions = +env.MAX_SESSIONS || 100;
  const maxOpen = +env.MAX_OPEN_SESSIONS || 40;
  const open = new Map(); // id -> { ctx, seen, touched, inflight }

  const secret = (() => {
    if ((env.SESSION_SECRET ?? '').length >= 16) return env.SESSION_SECRET;
    const file = resolve(dir, '.session-secret');
    try { return readFileSync(file, 'utf8').trim() || (() => { throw new Error('empty'); })(); } catch { /* create below */ }
    const fresh = randomBytes(32).toString('hex');
    try { writeFileSync(file, fresh, { mode: 0o600 }); } catch { /* read-only disk: the secret lives for this process only */ }
    return fresh;
  })();
  const sign = id => createHmac('sha256', secret).update(id).digest('base64url');
  const pathOf = id => {
    if (!ID.test(id)) throw fail(400, 'Invalid session.');
    const p = resolve(root, id);
    if (!p.startsWith(root + sep)) throw fail(400, 'Invalid session.'); // defence in depth
    return p;
  };

  const cookieValue = req => {
    for (const part of String(req.headers.cookie ?? '').split(';')) {
      const [name, ...rest] = part.trim().split('=');
      if (name === COOKIE) return rest.join('=');
    }
    return null;
  };
  /** Returns the session id when the cookie is well-formed and correctly signed, else null. */
  const verify = value => {
    const [id, sig = ''] = String(value ?? '').split('.');
    if (!ID.test(id)) return null;
    const a = Buffer.from(sig), b = Buffer.from(sign(id));
    return a.length === b.length && timingSafeEqual(a, b) ? id : null;
  };
  const setCookie = (req, res, id) => res.append('Set-Cookie',
    `${COOKIE}=${id}.${sign(id)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(ttlMs / 1000)}${req.secure || env.COOKIE_SECURE === 'true' ? '; Secure' : ''}`);
  const clearCookie = res => res.append('Set-Cookie', `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);

  const busy = e => e.inflight > 0 || Boolean(e.ctx.busy?.());
  const closeEntry = (id, e) => { open.delete(id); try { e.ctx.close(); } catch { /* already closed */ } };
  const lastActivity = id => { try { return statSync(pathOf(id)).mtimeMs; } catch { return 0; } };
  const onDisk = () => readdirSync(root).filter(n => ID.test(n));

  function remove(id) {
    const e = open.get(id);
    if (e) closeEntry(id, e);
    rmSync(pathOf(id), { recursive: true, force: true });
  }

  /** Closes idle sessions (frees memory) and deletes expired ones (frees disk). Sessions with work in progress are left alone. */
  function sweep(now = Date.now()) {
    for (const [id, e] of open) if (!busy(e) && now - e.seen > idleMs) closeEntry(id, e);
    for (const id of onDisk()) {
      const e = open.get(id);
      if (e && busy(e)) continue;
      if (now - Math.max(lastActivity(id), e?.seen ?? 0) > ttlMs) remove(id);
    }
  }

  function openSession(id) {
    const folder = pathOf(id);
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    let ctx;
    try { ctx = build(folder); } catch {
      // An unreadable or corrupt store (for example after a crash mid-write) is reset instead of breaking this visitor.
      console.warn('A session store could not be read and was reset.');
      rmSync(folder, { recursive: true, force: true });
      mkdirSync(folder, { recursive: true, mode: 0o700 });
      ctx = build(folder);
    }
    if (open.size >= maxOpen) {
      const idle = [...open].filter(([, e]) => !busy(e)).sort((a, b) => a[1].seen - b[1].seen)[0];
      if (idle) closeEntry(...idle);
    }
    const entry = { ctx, seen: Date.now(), touched: 0, inflight: 0 };
    open.set(id, entry);
    return entry;
  }

  /** Express middleware: identifies the visitor, creates a session when needed and sets req.session / req.ctx. */
  function attach(req, res, next) {
    try {
      const raw = cookieValue(req);
      let id = verify(raw), lost = false;
      if (id && !open.has(id) && !existsSync(pathOf(id))) lost = true; // valid cookie, but its data is gone (restart or expiry)
      if (!id) {
        lost = Boolean(raw); // a cookie existed but is unknown (e.g. signed with a previous server secret)
        if (onDisk().length >= maxSessions) sweep();
        if (onDisk().length >= maxSessions) throw fail(503, 'The demo is at capacity right now. Please try again later.');
        id = randomBytes(24).toString('hex');
        setCookie(req, res, id);
      }
      const entry = open.get(id) ?? openSession(id);
      const now = Date.now();
      entry.seen = now;
      if (now - entry.touched > 60000) { entry.touched = now; try { utimesSync(pathOf(id), new Date(now), new Date(now)); } catch { /* ignore */ } }
      entry.inflight++;
      res.once('close', () => { entry.inflight--; });
      req.session = { id, lost, fresh: !verify(raw), ttlHours: Math.round(ttlMs / 3600e3) };
      req.ctx = entry.ctx;
      next();
    } catch (e) { next(e); }
  }

  const timer = setInterval(sweep, 10 * 60e3);
  timer.unref();

  return {
    attach, sweep, setCookie, clearCookie,
    /** Deletes one visitor's data completely. */
    destroy: remove,
    /** Administrator action: deletes every session. */
    purgeAll() { const n = onDisk().length; for (const id of onDisk()) remove(id); return n; },
    count: () => onDisk().length,
    fingerprint: id => createHash('sha256').update(id).digest('hex').slice(0, 8),
    close() { clearInterval(timer); for (const [id, e] of open) closeEntry(id, e); }
  };
}
