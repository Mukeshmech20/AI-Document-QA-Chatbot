import express from 'express';
import rateLimit from 'express-rate-limit';
import { fileURLToPath } from 'node:url';
import { mkdirSync } from 'node:fs';
import { openStore } from './store.js';
import { vectorIndex } from './services/vectorIndex.js';
import { createServices } from './services/index.js';
import { createControllers } from './controllers/index.js';
import { mountRoutes } from './routes/index.js';
import { security } from './middleware/security.js';
import { errors } from './middleware/errors.js';

export function createApp({ ai, dir = 'data', env = process.env }) {
  mkdirSync(dir, { recursive: true });
  const { db, save: persist, close } = openStore(dir);
  const vectors = vectorIndex({ db, persist, ai, dir });

  const app = express();
  security(app, env);
  app.use(express.json({ limit: '32kb' }), express.static(fileURLToPath(new URL('../dist', import.meta.url))));
  app.use('/api', rateLimit({ windowMs: 60000, limit: 240 }));
  // Questions and uploads are the expensive operations (they call the AI provider), so they get a tighter limit.
  const heavy = rateLimit({ windowMs: 60000, limit: 60, message: { error: 'Too many requests. Wait a moment and try again.' } });
  app.post(['/api/chat', '/api/documents/upload', '/api/documents/:id/reindex', '/api/health/check'], heavy);
  mountRoutes(app, createControllers(createServices({ db, save: vectors.save, ai, env, vectors })), env);
  errors(app);
  app.close = close;
  return app;
}
