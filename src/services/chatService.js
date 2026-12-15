import { randomUUID } from 'node:crypto';
import { fail } from '../errors.js';
import { find } from '../utils.js';
import { answer } from './rag.js';
import { isStale } from './documentService.js';

export function createChatService({ db, save, ai, vectors }) {
  return {
    history: () => db.chats.map(({ id, title }) => ({ id, title })),
    get: id => find(db.chats, id),
    rename(id, title) {
      const chat = find(db.chats, id);
      title = String(title ?? '').trim();
      if (!title) throw fail(400, 'Enter a title.');
      chat.title = title.slice(0, 60);
      save();
      return { id: chat.id, title: chat.title };
    },
    remove(id) {
      db.chats.splice(db.chats.indexOf(find(db.chats, id)), 1);
      save();
    },
    /** Retrieves passages, asks the model and stores the exchange. `cancelled()` lets the caller drop the result (user pressed Stop). */
    async ask({ chatId, documentIds = [], regenerate, question: asked }, cancelled = () => false) {
      const old = chatId ? find(db.chats, chatId) : null;
      const prior = regenerate ? old?.messages.slice(0, -2) : old?.messages;
      const question = regenerate ? old?.messages.at(-2)?.content : asked;
      if (typeof question !== 'string' || !question.trim() || question.length > 2000 || !Array.isArray(documentIds)) throw fail(400, 'Enter a question of up to 2000 characters.');
      const inScope = d => d.status === 'ready' && (!documentIds.length || documentIds.includes(d.id));
      const stale = db.documents.filter(d => inScope(d) && isStale(db, ai, d));
      if (stale.length) throw fail(409, `${stale.map(d => d.name).join(', ')} ${stale.length > 1 ? 'were' : 'was'} indexed with a different embedding model. Use "Re-index" in the document list, or select other documents.`);
      const chunks = db.chunks.filter(c => c.model === ai.embedModel && (!documentIds.length || documentIds.includes(c.docId)));
      if (!chunks.length) throw fail(409, 'No processed documents in scope. Upload one or wait for processing.');
      // Earlier question/answer pairs only help the model understand references like "that one"; they are never evidence.
      const turns = [];
      for (let i = 0; i + 1 < (prior?.length ?? 0); i++) if (prior[i].role === 'user' && prior[i + 1].role === 'assistant' && prior[i + 1].status === 'answered') turns.push({ question: prior[i].content, answer: prior[i + 1].content });
      const result = await answer({ question, chunks, ai, index: vectors.current(), all: vectors.indexed(), k: db.settings.topK, minScore: db.settings.minScore,
        history: prior?.filter(m => m.role === 'user').map(m => m.content), turns });
      if (cancelled()) return null;
      const chat = old ?? { id: randomUUID(), title: question.slice(0, 60), messages: [] };
      if (!old) db.chats.unshift(chat);
      if (regenerate) chat.messages.splice(-2);
      const time = new Date().toISOString();
      chat.messages.push({ role: 'user', content: question, time }, { role: 'assistant', content: result.answer, status: result.status, sources: result.sources, ...(result.reason && { reason: result.reason }), ...(result.uncited && { uncited: true }), time });
      save();
      return { chatId: chat.id };
    }
  };
}
