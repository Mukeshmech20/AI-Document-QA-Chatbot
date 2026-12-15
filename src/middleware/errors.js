export function errors(app) {
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    const status = err.code === 'LIMIT_FILE_SIZE' ? 413 : err.status || 500;
    res.status(status).json({ error: status === 413 ? 'The file or request is too large.' : err.expose ? err.message : 'Request failed.' });
  });
}
