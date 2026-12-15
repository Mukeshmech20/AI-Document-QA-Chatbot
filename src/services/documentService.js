import { createHash, randomUUID } from 'node:crypto';
import { fail } from '../errors.js';
import { find } from '../utils.js';
import { usable } from './rag.js';
import { MIME, fileType, isSupportedType } from './extraction.js';

/** A ready document whose chunks were embedded by a different model than the one now configured cannot be searched correctly. */
export const isStale = (db, ai, doc) => doc.status === 'ready' && !db.chunks.some(c => c.docId === doc.id && usable(ai)(c));

/** Display name only (files are never written to disk): no path parts, no control characters. */
// eslint-disable-next-line no-control-regex
const safeName = (name, type) => String(name).replace(/\\/g, '/').split('/').pop().replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(-150) || `document.${type}`;

export function createDocumentService({ db, save, ingest, reindex, ai, env = {} }) {
  const maxDocs = +env.MAX_DOCS_PER_SESSION || 5;
  return {
    list: () => db.documents.map(d => (isStale(db, ai, d) ? { ...d, needsReindex: true } : d)),
    /** Starts re-embedding a stale document in the background. */
    reindex(id) {
      const doc = find(db.documents, id);
      if (doc.status === 'processing') throw fail(409, 'This document is still being processed.');
      if (!isStale(db, ai, doc)) throw fail(409, 'This document is already up to date.');
      if (!db.chunks.some(c => c.docId === doc.id)) throw fail(409, 'No stored text to re-index. Delete the document and upload it again.');
      doc.status = 'processing';
      reindex(doc);
      return doc;
    },
    /** Validates an uploaded file, records it, and starts background processing. Returns the new record. */
    accept({ buffer, size, originalname, mimetype }) {
      const type = fileType(originalname);
      if (!isSupportedType(type) || ![MIME[type], 'application/octet-stream'].includes(mimetype)) throw fail(415, 'Upload a PDF, DOCX or TXT file.');
      if (db.documents.filter(d => d.status !== 'failed').length >= maxDocs) throw fail(409, `This demo allows up to ${maxDocs} documents at a time. Delete one to upload another.`);
      const hash = createHash('sha256').update(buffer).digest('hex');
      if (db.documents.some(d => d.hash === hash && d.status !== 'failed')) throw fail(409, 'This document is already uploaded.');
      const doc = { id: randomUUID(), name: safeName(originalname, type), type, size, hash, uploaded: new Date().toISOString(), status: 'processing' };
      db.documents.push(doc);
      ingest(doc, buffer); // sets stage "extracting" synchronously, then continues in the background
      save();
      return doc;
    },
    remove(id) {
      const doc = find(db.documents, id);
      db.documents.splice(db.documents.indexOf(doc), 1);
      db.chunks = db.chunks.filter(c => c.docId !== doc.id);
      save();
    }
  };
}
