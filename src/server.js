import { createApp } from './app.js';
import { openai } from './services/openai.js';
import { ollama } from './services/ollama.js';
import { resolveBinding } from './config.js';

try { process.loadEnvFile(); } catch { /* .env is optional */ }

let binding;
try {
  binding = resolveBinding(process.env);
} catch (e) {
  console.error(e.message);
  process.exit(1);
}

const { host, port, remote } = binding;

const provider = (process.env.AI_PROVIDER || 'ollama').toLowerCase();

let ai;

if (provider === 'ollama') {
  ai = ollama();
} else if (provider === 'openai') {
  ai = openai();
} else {
  console.error(`Unsupported AI_PROVIDER: ${provider}`);
  process.exit(1);
}

createApp({
  ai,
  dir: process.env.DATA_DIR || 'data'
}).listen(port, host, async () => {
  console.log(`AI Provider: ${provider}`);
  console.log(`Chat Model: ${ai.chatModel}`);
  console.log(`Embedding Model: ${ai.embedModel}`);
  console.log(`http://${host}:${port}`);

  if (remote) {
    console.warn('WARNING: Remote access is enabled. This app has no login.');
  }
  // Tell the operator immediately if the AI provider is not usable, instead of failing on the first question.
  const status = await ai.status?.();
  if (status) console.log(`Provider check: ${status.message}`);
});