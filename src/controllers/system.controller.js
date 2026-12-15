export const systemController = ({ ai, settings }) => ({
  getSettings: (req, res) => res.json(settings.get()),
  updateSettings: (req, res) => res.json(settings.update(req.body)),
  // Reports only whether a key exists, never the key itself.
  health: async (req, res) => res.json({
    ok: true, provider: ai.provider ?? 'custom', configured: ai.configured, chatModel: ai.chatModel, embeddingModel: ai.embedModel, vectorStore: 'FAISS (local)',
    providerStatus: ai.status ? await ai.status() : null
  }),
  checkProvider: async (req, res) => { await (ai.check ? ai.check() : ai.embed(['ping'])); res.json({ ok: true }); }
});
