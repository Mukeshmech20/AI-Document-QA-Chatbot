import mammoth from 'mammoth';
import { extractText, getDocumentProxy } from 'unpdf';
import { fail } from '../errors.js';

export const MIME = {
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  txt: 'text/plain'
};
export const fileType = name => name.toLowerCase().split('.').pop();
export const isSupportedType = type => Object.hasOwn(MIME, type);

/** Reads text from a PDF, DOCX or TXT buffer. Returns the file type, PDF page count and cleaned pages. */
export async function extractDocument(name, buf, { maxPages = 200, maxChars = 500000 } = {}) {
  const ext = fileType(name);
  if (!buf.length) throw fail(400, 'The file is empty.');
  let pages;
  try {
    if (ext === 'pdf' && buf.subarray(0, 5).toString() === '%PDF-') {
      const pdf = await getDocumentProxy(new Uint8Array(buf));
      if (pdf.numPages > maxPages) throw fail(413, `This PDF has ${pdf.numPages} pages. The limit is ${maxPages}.`);
      const { text } = await extractText(pdf, { mergePages: false });
      pages = text.map((t, i) => ({ page: i + 1, text: t }));
    } else if (ext === 'docx' && buf.subarray(0, 2).toString() === 'PK') {
      pages = [{ page: null, text: (await mammoth.extractRawText({ buffer: buf })).value }];
    } else if (ext === 'txt' && !buf.includes(0)) {
      pages = [{ page: null, text: new TextDecoder('utf-8', { fatal: true }).decode(buf) }];
    } else throw fail(415, 'Upload a real PDF, DOCX or UTF-8 TXT file.');
  } catch (e) {
    throw e.expose ? e : fail(422, 'The file could not be read. It may be corrupted or protected.');
  }
  const pageCount = ext === 'pdf' ? pages.length : null;
  pages = pages.map(p => ({ ...p, text: p.text.replace(/\r\n?/g, '\n').replace(/[^\S\n]+/g, ' ').replace(/ ?\n ?/g, '\n').replace(/\n{3,}/g, '\n\n').trim() })).filter(p => p.text);
  if (!pages.length) throw fail(422, 'No text found. Scanned documents need OCR first.');
  if (pages.reduce((n, p) => n + p.text.length, 0) > maxChars) throw fail(413, `This document contains more than ${maxChars.toLocaleString('en-US')} characters of text, which is over the limit.`);
  return { type: ext, pageCount, pages };
}
export const extractPages = async (name, buf) => (await extractDocument(name, buf)).pages;

// Chunks never cross pages, so each page citation stays exact.
export function chunkPages(pages, size = 1200, overlap = 200) {
  if (!(size > 0 && overlap >= 0 && overlap < size / 2)) throw new Error('CHUNK_OVERLAP must be under half of CHUNK_SIZE.');
  const out = [];
  for (const { page, text } of pages) {
    for (let start = 0; start < text.length;) {
      let end = Math.min(start + size, text.length);
      if (end < text.length) {
        const part = text.slice(start, end);
        const cut = Math.max(part.lastIndexOf('\n\n'), part.lastIndexOf('. ') + 1);
        if (cut > size / 2) end = start + cut;
      }
      out.push({ page, text: text.slice(start, end).trim() });
      if (end === text.length) break;
      start = end - overlap;
    }
  }
  return out;
}
