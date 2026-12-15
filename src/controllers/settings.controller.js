export const settingsController = ({ settings }) => ({
  get: (req, res) => res.json(settings.get()),
  update: (req, res) => res.json(settings.update(req.body))
});
