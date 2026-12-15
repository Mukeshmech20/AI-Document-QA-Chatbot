// Generates REAL PDF, DOCX and TXT files in memory for the tests (no fixtures on disk).
import JSZip from 'jszip';

const escapePdf = s => s.replace(/[\\()]/g, '\\$&');

/** A valid multi-page PDF with a correct cross-reference table. `pages` is an array of arrays of text lines (ASCII). */
export function makePdf(pages, { title = 'Generated test PDF' } = {}) {
  const total = 4 + pages.length * 2; // catalog, pages, font, info + (page, content) per page
  const bodies = new Map();
  bodies.set(1, '<</Type/Catalog/Pages 2 0 R>>');
  bodies.set(2, `<</Type/Pages/Kids[${pages.map((_, i) => `${5 + i * 2} 0 R`).join(' ')}]/Count ${pages.length}>>`);
  bodies.set(3, '<</Type/Font/Subtype/Type1/BaseFont/Helvetica/Encoding/WinAnsiEncoding>>');
  bodies.set(4, `<</Title (${escapePdf(title)})/Producer (qa-chatbot tests)>>`);
  pages.forEach((lines, i) => {
    const stream = `BT /F1 12 Tf 50 740 Td 16 TL ${lines.map(l => `(${escapePdf(l)}) Tj T*`).join(' ')} ET`;
    bodies.set(5 + i * 2, `<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]/Contents ${6 + i * 2} 0 R/Resources<</Font<</F1 3 0 R>>>>>>`);
    bodies.set(6 + i * 2, `<</Length ${stream.length}>>\nstream\n${stream}\nendstream`);
  });
  let out = '%PDF-1.4\n';
  const offsets = [];
  for (let n = 1; n <= total; n++) { offsets.push(out.length); out += `${n} 0 obj\n${bodies.get(n)}\nendobj\n`; }
  const xref = out.length;
  out += `xref\n0 ${total + 1}\n0000000000 65535 f \n${offsets.map(o => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  out += `trailer\n<</Size ${total + 1}/Root 1 0 R/Info 4 0 R>>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

const escapeXml = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** A valid DOCX package. `paragraphs` is an array of strings, or { text, heading: true }. */
export async function makeDocx(paragraphs, { title = 'Generated test DOCX', author = 'Test Author' } = {}) {
  const zip = new JSZip();
  zip.file('[Content_Types].xml', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/></Types>');
  zip.file('_rels/.rels', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/></Relationships>');
  zip.file('docProps/core.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>${escapeXml(title)}</dc:title><dc:creator>${escapeXml(author)}</dc:creator></cp:coreProperties>`);
  const body = paragraphs.map(p => {
    const { text, heading } = typeof p === 'string' ? { text: p } : p;
    return `<w:p>${heading ? '<w:pPr><w:pStyle w:val="Heading1"/></w:pPr>' : ''}<w:r><w:t xml:space="preserve">${escapeXml(text)}</w:t></w:r></w:p>`;
  }).join('');
  zip.file('word/document.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}</w:body></w:document>`);
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}

export const makeTxt = (text, { crlf = false } = {}) => Buffer.from(crlf ? text.replace(/\n/g, '\r\n') : text, 'utf8');
