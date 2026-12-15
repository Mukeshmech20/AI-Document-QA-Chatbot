import { createHash } from 'node:crypto';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import faiss from 'faiss-node';
import { buildIndex } from './rag.js';

/**
 * Keeps the FAISS file in step with the chunks stored in SQLite.
 * Alongside faiss.index a small faiss.meta.json records WHICH chunks (in which order), embedding model and vector size
 * the index was built from. If the two ever disagree (crash between the two writes, changed embedding model, edited
 * database) the index is rebuilt from SQLite instead of silently returning results for the wrong chunks.
 */
export function vectorIndex({ db, persist, ai, dir }) {
  const path = `${dir}/faiss.index`, metaPath = `${dir}/faiss.meta.json`;
  const indexed = () => db.chunks.filter(c => c.model === ai.embedModel);
  const describe = chunks => ({
    model: ai.embedModel, count: chunks.length, dimension: chunks[0]?.vector.length ?? 0,
    fingerprint: createHash('sha256').update(chunks.map(c => c.id).join('\n')).digest('hex')
  });
  let index = null;

  const reindex = () => {
    const chunks = indexed();
    index = buildIndex(chunks);
    if (index) { index.write(path); writeFileSync(metaPath, JSON.stringify(describe(chunks))); }
    else { rmSync(path, { force: true }); rmSync(metaPath, { force: true }); }
  };
  const inStep = () => {
    const chunks = indexed();
    if ((index?.ntotal() ?? 0) !== chunks.length) return false;
    if (!chunks.length) return true;
    try {
      const meta = JSON.parse(readFileSync(metaPath, 'utf8')), want = describe(chunks);
      return index.getDimension() === want.dimension && ['model', 'count', 'dimension', 'fingerprint'].every(k => meta[k] === want[k]);
    } catch { return false; }
  };

  try { index = faiss.IndexFlatIP.read(path); } catch { /* missing or unreadable: rebuilt below */ }
  if (!inStep()) reindex();
  const save = () => { persist(); if (!inStep()) reindex(); };
  return { save, indexed, current: () => index, reindex };
}
