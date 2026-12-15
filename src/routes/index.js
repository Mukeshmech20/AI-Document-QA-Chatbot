import system from './system.js';
import documents from './documents.js';
import chat from './chat.js';

/** Mounts every route under /api. Routes only wire URLs to controllers. */
export function mountRoutes(app, controllers, env) {
  app.use('/api', system(controllers), documents(controllers, env), chat(controllers));
}
