import { Router } from 'express';
import settings from './settings.js';
import documents from './documents.js';
import chat from './chat.js';

/** One router per visitor session. Routes only wire URLs to controllers. */
export const buildRouter = (controllers, env) => Router().use(settings(controllers), documents(controllers, env), chat(controllers));
