export const chatController = ({ chat }) => ({
  history: (req, res) => res.json(chat.history()),
  get: (req, res) => res.json(chat.get(req.params.id)),
  rename: (req, res) => res.json(chat.rename(req.params.id, req.body?.title)),
  remove: (req, res) => { chat.remove(req.params.id); res.status(204).end(); },
  ask: async (req, res) => {
    const saved = await chat.ask(req.body ?? {}, () => res.destroyed); // destroyed = stopped by the user
    if (saved) res.json(saved);
  }
});
