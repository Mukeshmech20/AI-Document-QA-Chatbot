import { createIngest, createReindex, markInterrupted } from './ingest.js';
import { createDocumentService } from './documentService.js';
import { createChatService } from './chatService.js';
import { createSettingsService } from './settingsService.js';

/** Business logic. Services know nothing about HTTP; controllers translate between the two. */
export function createServices({ db, save, ai, env, vectors }) {
  if (markInterrupted(db)) save();
  const ingest = createIngest({ db, save, ai, env });
  return {
    ai,
    documents: createDocumentService({ db, save, ingest, reindex: createReindex({ db, save, ai }), ai, env }),
    chat: createChatService({ db, save, ai, vectors }),
    settings: createSettingsService({ db, save, env })
  };
}
