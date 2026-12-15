import { fail } from '../errors.js';

export function createSettingsService({ db, save, env }) {
  db.settings ??= { topK: +env.TOP_K || 5, minScore: +(env.MIN_SCORE ?? 0.25) };
  return {
    get: () => ({ ...db.settings, chunkSize: +env.CHUNK_SIZE || 1200, chunkOverlap: +(env.CHUNK_OVERLAP ?? 200) }),
    update(body) {
      const { topK, minScore } = body ?? {};
      if (!(Number.isInteger(topK) && topK >= 1 && topK <= 10 && typeof minScore === 'number' && minScore >= 0 && minScore <= 1)) throw fail(400, 'Top-K must be 1 to 10 and threshold 0 to 1.');
      db.settings = { topK, minScore };
      save();
      return db.settings;
    }
  };
}
