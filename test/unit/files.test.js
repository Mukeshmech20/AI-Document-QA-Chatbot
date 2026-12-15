import test from 'node:test';
import assert from 'node:assert/strict';
import JSZip from 'jszip';
import { extractPages } from '../../src/services/extraction.js';

test('extracts real PDF text with page number', async () => {
  const s = 'BT /F1 12 Tf 20 100 Td (Hello PDF) Tj ET';
  const pdf = `%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>endobj\n4 0 obj<</Length ${s.length}>>stream\n${s}\nendstream endobj\n5 0 obj<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF`;
  assert.deepEqual(await extractPages('a.pdf', Buffer.from(pdf)), [{ page: 1, text: 'Hello PDF' }]);
});
test('extracts real DOCX text', async () => {
  const zip = new JSZip();
  zip.file('[Content_Types].xml', '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>');
  zip.file('word/document.xml', '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Hello DOCX</w:t></w:r></w:p></w:body></w:document>');
  const [page] = await extractPages('a.docx', await zip.generateAsync({ type: 'nodebuffer' }));
  assert.equal(page.text, 'Hello DOCX');
});
