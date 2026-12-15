import { systemController } from './system.controller.js';
import { documentsController } from './documents.controller.js';
import { chatController } from './chat.controller.js';

export const createControllers = services => ({
  system: systemController(services),
  documents: documentsController(services),
  chat: chatController(services)
});
