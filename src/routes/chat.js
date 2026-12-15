import { Router } from 'express';

// `/history` is registered before `/:id` so it is not read as a chat id.
export default ({ chat }) => Router()
  .get('/chat/history', chat.history)
  .post('/chat', chat.ask)
  .get('/chat/:id', chat.get)
  .patch('/chat/:id', chat.rename)
  .delete('/chat/:id', chat.remove);
