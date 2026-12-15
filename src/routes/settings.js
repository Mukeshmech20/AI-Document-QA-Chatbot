import { Router } from 'express';

export default ({ settings }) => Router()
  .get('/settings', settings.get)
  .patch('/settings', settings.update);
