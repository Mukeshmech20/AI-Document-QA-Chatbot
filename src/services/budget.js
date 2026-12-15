import { fail } from '../errors.js';

const day = now => new Date(now()).toISOString().slice(0, 10); // Cloudflare's free allocation resets at 00:00 UTC

/**
 * Hard application-level ceiling in front of a hosted provider. Counts calls per UTC day and refuses further ones
 * BEFORE they reach the provider, so a public demo cannot burn through the free allocation (and never pays for more).
 * The counters live in memory: a restart resets them, while Cloudflare's own free limit keeps applying.
 */
export function withDailyBudget(ai, { chatLimit = 400, embedLimit = 4000, now = Date.now } = {}) {
  let today = day(now), chats = 0, embeds = 0;
  const roll = () => { const d = day(now); if (d !== today) { today = d; chats = 0; embeds = 0; } };
  const stop = () => fail(429, 'This demo reached its daily free-usage limit. Nothing was charged. It resets at 00:00 UTC; please try again later.');
  return {
    ...ai,
    async embed(texts) {
      roll();
      if (embeds + texts.length > embedLimit) throw stop();
      embeds += texts.length;
      return ai.embed(texts);
    },
    async chat(messages) {
      roll();
      if (chats + 1 > chatLimit) throw stop();
      chats += 1;
      return ai.chat(messages);
    },
    usage: () => { roll(); return { day: today, chats, embeds, chatLimit, embedLimit }; }
  };
}
