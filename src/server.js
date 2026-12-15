import { createApp } from './app.js';
import { cloudflare } from './services/cloudflare.js';
import { withDailyBudget } from './services/budget.js';
import { ollama } from './services/ollama.js';
import { resolveBinding } from './config.js';

try { process.loadEnvFile(); } catch { /* .env is optional (hosted platforms set real environment variables) */ }

let binding;
try {
  binding = resolveBinding(process.env);
} catch (e) {
  console.error(e.message);
  process.exit(1);
}
const { host, port, remote } = binding;

// Only two providers exist, and there is no fallback between them: Ollama (local testing) or Cloudflare Workers AI (hosted).
const provider = (process.env.AI_PROVIDER || 'ollama').toLowerCase();
let ai;
if (provider === 'ollama') ai = ollama();
else if (provider === 'cloudflare') {
  ai = withDailyBudget(cloudflare(), { chatLimit: +process.env.DAILY_CHAT_LIMIT || 400, embedLimit: +process.env.DAILY_EMBED_LIMIT || 4000 });
} else {
  console.error(`Unsupported AI_PROVIDER "${provider}". Use "ollama" (local testing) or "cloudflare" (hosted).`);
  process.exit(1);
}

const app = createApp({ ai, dir: process.env.DATA_DIR || 'data' });
const server = app.listen(port, host, async () => {
  console.log(`AI Provider: ${provider}`);
  console.log(`Chat Model: ${ai.chatModel}`);
  console.log(`Embedding Model: ${ai.embeddingModel ?? ai.embedModel}`);
  console.log(`Listening on http://${host}:${port}`);
  if (remote) console.warn('Hosting mode: documents are kept per anonymous browser session and are temporary.');
  // Tell the operator immediately if the AI provider is not usable (cloudflare: credentials only, no request is sent).
  const status = await ai.status?.();
  if (status) console.log(`Provider check: ${status.message}`);
});

const stop = () => { server.close(() => { app.close(); process.exit(0); }); setTimeout(() => process.exit(0), 5000).unref(); };
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
process.on('unhandledRejection', e => console.error('Unhandled error:', e?.message ?? 'unknown'));
