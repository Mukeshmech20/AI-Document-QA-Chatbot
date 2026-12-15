import { fail } from '../errors.js';

export const documentsController = ({ documents }) => ({
  list: (req, res) => res.json(documents.list()),
  upload: (req, res) => {
    if (!req.file) throw fail(400, 'Choose a file.');
    res.status(202).json(documents.accept(req.file));
  },
  reindex: (req, res) => res.status(202).json(documents.reindex(req.params.id)),
  remove: (req, res) => { documents.remove(req.params.id); res.status(204).end(); }
});
