import { extractDocument, chunkPages } from './extraction.js';
import { fail } from '../errors.js';

/** Server-side processing stages, in order. "uploading" is measured by the browser while the bytes are in flight. */
export const STAGES = ['extracting', 'chunking', 'embedding', 'indexing', 'completed'];

// Every transition is written when the work really starts, and logged with a timestamp.
const enter = (doc, stage) => {
  doc.stage = stage;
  (doc.history ??= []).push({ stage, at: new Date().toISOString() });
};

/** After a crash or restart no job is running, so anything still "processing" cannot finish. */
export function markInterrupted(db) {
  let changed = false;
  for (const doc of db.documents) {
    if (doc.status !== 'processing') continue;
    Object.assign(doc, { status: 'failed', failedStage: doc.stage || 'extracting', error: 'Interrupted. Delete and upload again.' });
    enter(doc, 'failed');
    changed = true;
  }
  return changed;
}

export function createIngest({ db, save, ai, env }) {
  return async function ingest(doc, buf) {
    try {
      enter(doc, 'extracting');
      const { type, pageCount, pages } = await extractDocument(doc.name, buf, { maxPages: +env.MAX_PDF_PAGES || 200, maxChars: +env.MAX_DOC_CHARS || 500000 });
      enter(doc, 'chunking');
      const pieces = chunkPages(pages, +env.CHUNK_SIZE || 1200, +(env.CHUNK_OVERLAP ?? 200));
      const maxChunks = +env.MAX_CHUNKS_PER_DOC || 400;
      if (pieces.length > maxChunks) throw fail(413, `This document splits into ${pieces.length} passages. The limit is ${maxChunks}. Upload a shorter file.`);
      enter(doc, 'embedding');
      const vectors = await ai.embed(pieces.map(p => p.text));
      if (!db.documents.includes(doc)) return; // deleted while processing
      // Storing the chunks and rebuilding/writing the FAISS index happen in one synchronous step,
      // so a question can never see chunks that the index does not contain yet.
      enter(doc, 'indexing');
      db.chunks.push(...pieces.map((p, i) => ({ ...p, id: `${doc.id}:${i}`, docId: doc.id, name: doc.name, model: ai.embedModel, uploaded: doc.uploaded, vector: vectors[i] })));
      Object.assign(doc, { status: 'ready', type, pageCount, charCount: pages.reduce((n, p) => n + p.text.length, 0), chunkCount: pieces.length });
      enter(doc, 'completed');
      save();
    } catch (e) {
      // "completed" is logged in the same synchronous step as persisting. If persisting or writing the FAISS file threw, it never completed.
      if (doc.stage === 'completed') { doc.history.pop(); doc.stage = 'indexing'; }
      Object.assign(doc, { status: 'failed', failedStage: doc.stage, error: e.expose ? e.message : 'Processing failed.' });
      delete doc.chunkCount;
      enter(doc, 'failed');
      db.chunks = db.chunks.filter(c => c.docId !== doc.id);
      try { save(); } catch { /* storage unavailable (e.g. closed); the in-memory status is still accurate */ }
    }
  };
}

/**
 * Re-embeds the stored chunk text of a document with the CURRENT embedding model (for example after switching from Cloudflare to
 * Ollama). The original file is not needed. If it fails, the old chunks stay untouched and the error is shown on the document.
 */
export function createReindex({ db, save, ai }) {
  return async function reindex(doc) {
    const mine = db.chunks.filter(c => c.docId === doc.id);
    try {
      enter(doc, 'embedding');
      const vectors = await ai.embed(mine.map(c => c.text));
      if (!db.documents.includes(doc)) return;
      enter(doc, 'indexing');
      mine.forEach((c, i) => Object.assign(c, { model: ai.embedModel, vector: vectors[i] }));
      db.chunks = [...db.chunks.filter(c => c.docId !== doc.id), ...mine]; // keeps one document's chunks together
      delete doc.reindexError;
      doc.status = 'ready';
      enter(doc, 'completed');
      save();
    } catch (e) {
      Object.assign(doc, { status: 'ready', stage: 'completed', reindexError: e.expose ? e.message : 'Re-indexing failed.' });
    }
  };
}
