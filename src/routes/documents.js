import { Router } from 'express';
import { uploadMiddleware } from '../middleware/upload.js';

export default ({ documents }, env) => Router()
  .get('/documents', documents.list)
  .post('/documents/upload', uploadMiddleware(env).single('file'), documents.upload)
  .post('/documents/:id/reindex', documents.reindex)
  .delete('/documents/:id', documents.remove);
