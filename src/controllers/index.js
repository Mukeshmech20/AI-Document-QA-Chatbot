import { settingsController } from './settings.controller.js';
import { documentsController } from './documents.controller.js';
import { chatController } from './chat.controller.js';

export const createControllers = services => ({
  settings: settingsController(services),
  documents: documentsController(services),
  chat: chatController(services)
});
