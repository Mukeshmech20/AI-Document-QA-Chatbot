import cors from 'cors';
import { isLoopbackHost, remoteAccessAllowed } from '../config.js';

export function security(app, env) {
  if (env.TRUST_PROXY) app.set('trust proxy', 1);
  const allowed = (env.CORS_ORIGIN || '').split(',').filter(Boolean);
  const remote = remoteAccessAllowed(env);
  app.disable('x-powered-by');
  app.use((req, res, next) => {
    res.set({
      'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer',
      'Permissions-Policy': 'camera=(), microphone=(), geolocation=()', 'Cross-Origin-Resource-Policy': 'same-origin',
      // Only this app's own files; no inline scripts. Styles allow inline attributes (React style props).
      'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'"
    });
    // Local-only by default: answer only to localhost host names (also blocks DNS-rebinding pages).
    if (!remote && !isLoopbackHost(URL.parse(`http://${req.get('host')}`)?.hostname ?? '')) return res.status(403).json({ error: 'Host not allowed. The app is local-only unless ALLOW_REMOTE_ACCESS=true.' });
    const origin = req.get('origin');
    if (origin && !allowed.includes(origin) && URL.parse(origin)?.host !== req.get('host')) return res.status(403).json({ error: 'Origin not allowed.' });
    next();
  }, cors({ origin: allowed }));
}
