import express from 'express';
import rateLimit from 'express-rate-limit';
import { createHash, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { openStore } from './store.js';
import { vectorIndex } from './services/vectorIndex.js';
import { createServices } from './services/index.js';
import { createControllers } from './controllers/index.js';
import { buildRouter } from './routes/index.js';
import { createSessionManager } from './services/sessions.js';
import { security } from './middleware/security.js';
import { errors } from './middleware/errors.js';
import { fail } from './errors.js';
import { remoteAccessAllowed } from './config.js';

const DIST = fileURLToPath(new URL('../dist', import.meta.url));
const digest = s => createHash('sha256').update(String(s)).digest();

/** Everything one visitor owns: SQLite + FAISS in their own folder, services, and a router bound to them. */
function buildSession({ ai, env, dir }) {
  const { db, save: persist, close } = openStore(dir);
  const vectors = vectorIndex({ db, persist, ai, dir });
  const services = createServices({ db, save: vectors.save, ai, env, vectors });
  return {
    router: buildRouter(createControllers(services), env), close,
    busy: () => db.documents.some(d => d.status === 'processing'),
    documentCount: () => db.documents.length
  };
}

export function createApp({ ai, dir = 'data', env = process.env }) {
  mkdirSync(dir, { recursive: true });
  const sessions = createSessionManager({ dir, env, build: folder => buildSession({ ai, env, dir: folder }) });
  const remote = remoteAccessAllowed(env);
  const adminToken = env.ADMIN_TOKEN || '';
  /** Administrator actions need "Authorization: Bearer <ADMIN_TOKEN>". Without ADMIN_TOKEN they are disabled. */
  const requireAdmin = (req, res, next) => {
    const given = /^Bearer (.+)$/.exec(req.get('authorization') ?? '')?.[1];
    if (adminToken && given && timingSafeEqual(digest(given), digest(adminToken))) return next();
    next(fail(403, 'Administrator access is required for this action.'));
  };
  // A connection test spends a little free quota. Locally with Ollama it costs nothing, so it stays open there.
  const mayTest = (req, res, next) => (ai.provider === 'ollama' && !remote ? next() : requireAdmin(req, res, next));

  const app = express();
  security(app, env);
  app.get('/healthz', (req, res) => res.json({ status: 'ok' })); // Render health check: never calls the AI provider
  app.use(express.json({ limit: '32kb' }));
  app.use(express.static(DIST, {
    index: false,
    setHeaders: (res, file) => res.set('Cache-Control', file.includes(`${DIST}/assets/`) || file.includes(`${DIST}\\assets\\`) ? 'public, max-age=31536000, immutable' : 'no-cache')
  }));

  app.use('/api', (req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });
  app.use('/api', rateLimit({ windowMs: 60000, limit: +env.RATE_LIMIT_PER_MIN || 240, message: { error: 'Too many requests. Wait a moment and try again.' } }));
  // Questions and uploads are the expensive operations (they call the AI provider), so they get a tighter limit.
  const heavy = rateLimit({ windowMs: 60000, limit: +env.RATE_LIMIT_HEAVY_PER_MIN || 60, message: { error: 'Too many requests. Wait a moment and try again.' } });
  app.post(['/api/chat', '/api/documents/upload', '/api/documents/:id/reindex', '/api/health/check'], heavy);

  // ----- Not tied to a visitor session -----
  app.get('/api/health', async (req, res) => res.json({
    ok: true, provider: ai.provider ?? 'custom', configured: ai.configured, chatModel: ai.chatModel, embeddingModel: ai.embeddingModel ?? ai.embedModel,
    vectorStore: 'FAISS', hosted: remote, canTest: ai.provider === 'ollama' && !remote,
    providerStatus: ai.status ? await ai.status() : null
  }));
  app.post('/api/health/check', mayTest, async (req, res) => { await (ai.check ? ai.check() : ai.embed(['ping'])); res.json({ ok: true }); });
  app.post('/api/admin/purge', requireAdmin, (req, res) => res.json({ deleted: sessions.purgeAll() }));

  // ----- Visitor session: everything below can only touch the caller's own data -----
  app.get('/api/session', sessions.attach, (req, res) => {
    if (!req.session.fresh) sessions.setCookie(req, res, req.session.id); // refreshes the cookie's lifetime (a new cookie was already set)
    res.json({
      lost: req.session.lost, ephemeral: true, ttlHours: req.session.ttlHours,
      limits: { maxDocuments: +env.MAX_DOCS_PER_SESSION || 5, maxFileMB: +env.MAX_FILE_MB || 10 }
    });
  });
  app.delete('/api/session', sessions.attach, (req, res) => { sessions.destroy(req.session.id); sessions.clearCookie(res); res.status(204).end(); });
  app.use('/api', sessions.attach, (req, res, next) => req.ctx.router(req, res, next));
  app.use('/api', (req, res) => res.status(404).json({ error: 'Not found.' }));

  // ----- Frontend (production build) with single-page-app fallback -----
  app.get('/{*page}', (req, res, next) => {
    if (!req.accepts('html')) return next();
    if (!existsSync(`${DIST}/index.html`)) return res.status(503).type('text').send('The frontend has not been built. Run "npm run build" first.');
    res.sendFile('index.html', { root: DIST, dotfiles: 'deny', headers: { 'Cache-Control': 'no-cache' } });
  });

  errors(app);
  app.close = () => sessions.close();
  app.sessions = sessions;
  return app;
}
