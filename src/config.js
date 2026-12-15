// Network exposure rules. The app has no user authentication (visitors are separated by anonymous browser
// sessions), so it only listens on the loopback interface unless the operator explicitly enables hosting.
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

export const isLoopbackHost = host => LOOPBACK.has(String(host).toLowerCase()) || /^127(\.\d{1,3}){3}$/.test(host);
export const remoteAccessAllowed = env => env.ALLOW_REMOTE_ACCESS === 'true';

export function resolveBinding(env = process.env) {
  const host = env.HOST || '127.0.0.1';
  const port = Number(env.PORT ?? 3000);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`Invalid PORT "${env.PORT}".`);
  const remote = remoteAccessAllowed(env);
  if (!isLoopbackHost(host) && !remote) {
    throw new Error(`Refusing to listen on "${host}": this app has no authentication, so it only listens on localhost by default. ` +
      'To host it publicly set ALLOW_REMOTE_ACCESS=true; each visitor then gets an isolated anonymous session (see README, "Security").');
  }
  return { host, port, remote };
}
