import { Router } from 'express';

export default ({ system }) => Router()
  .get('/settings', system.getSettings)
  .patch('/settings', system.updateSettings)
  .get('/health', system.health)
  .post('/health/check', system.checkProvider);
