// Robust handling of structured (JSON) replies from language models.
// Small local models often wrap JSON in prose or code fences, use slightly different key names,
// or write citations as "[1]" instead of 1. These helpers turn such replies into one strict shape.

/** Returns every balanced top-level {...} block in `text` (string-aware, so braces inside strings are ignored). */
export function jsonObjectCandidates(text) {
  const found = [];
  const s = String(text ?? '');
  for (let start = s.indexOf('{'); start !== -1; start = s.indexOf('{', start + 1)) {
    let depth = 0, inString = false, escaped = false;
    for (let i = start; i < s.length; i++) {
      const ch = s[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') inString = true;
      else if (ch === '{') depth++;
      else if (ch === '}' && --depth === 0) { found.push(s.slice(start, i + 1)); start = i; break; }
    }
  }
  return found;
}

/** Parses the first JSON object found in `text`. Returns null when there is none. */
export function extractJson(text) {
  const raw = String(text ?? '').replace(/```(?:json)?/gi, '');
  for (const candidate of [raw.trim(), ...jsonObjectCandidates(raw)]) {
    try {
      const value = JSON.parse(candidate);
      if (value && typeof value === 'object' && !Array.isArray(value)) return value;
    } catch { /* try the next candidate */ }
  }
  return null;
}

const truthy = v => v === true || (typeof v === 'string' && /^(true|yes|supported)$/i.test(v.trim()));
const falsy = v => v === false || (typeof v === 'string' && /^(false|no|unsupported|not supported)$/i.test(v.trim()));

/** Turns whatever the model wrote for one citation (1, "1", "[1]", "passage 2", {id: 3}) into a positive integer, or null. */
export function citationNumber(value) {
  if (typeof value === 'number') return Number.isInteger(value) && value > 0 ? value : null;
  if (value && typeof value === 'object') return citationNumber(value.id ?? value.ref ?? value.passage ?? value.index);
  const match = /\d+/.exec(String(value ?? ''));
  return match ? citationNumber(Number(match[0])) : null;
}

/** Inline markers such as [1], [2, 3] or [1][2] written inside an answer. */
export function inlineCitations(answer) {
  const ids = [];
  for (const [, group] of String(answer ?? '').matchAll(/\[(\d+(?:\s*[,;]\s*\d+)*)\]/g)) ids.push(...group.split(/[,;]/).map(Number));
  return ids;
}

const first = (obj, keys) => keys.map(k => obj[k]).find(v => v !== undefined && v !== null);

/**
 * Normalises a model reply (string or object) to { supported, answer, citations, listed }.
 *  - supported: true / false, or null when the model did not say
 *  - citations: positive integers, from the citation list first and from inline [n] markers otherwise
 *  - listed: how many citations the model explicitly listed (to tell "cited nothing" from "cited rubbish")
 * Throws a plain Error when there is no usable answer at all.
 */
export function normaliseAnswer(reply) {
  const out = typeof reply === 'object' && reply !== null ? reply : extractJson(reply);
  if (!out) {
    // The model ignored the JSON instruction but wrote an answer. Treat the text as the answer.
    const text = String(reply ?? '').replace(/```[a-z]*/gi, '').trim();
    if (!text) throw new Error('The model returned an empty reply.');
    if (/^[[{]/.test(text) || /"answer"\s*:/.test(text)) throw new Error('The model returned broken JSON.'); // cut off mid-way: never show it as an answer
    return { supported: null, answer: text, citations: [...new Set(inlineCitations(text))], listed: 0, plain: true };
  }
  const rawAnswer = first(out, ['answer', 'response', 'result', 'text', 'reply']);
  const answer = Array.isArray(rawAnswer) ? rawAnswer.map(String).join('\n') : typeof rawAnswer === 'string' ? rawAnswer.trim() : rawAnswer == null ? '' : JSON.stringify(rawAnswer);
  const flag = first(out, ['supported', 'is_supported', 'answerable', 'found']);
  const supported = truthy(flag) ? true : falsy(flag) ? false : null;
  const rawCitations = first(out, ['citations', 'citation', 'sources', 'references', 'passages']);
  const listedValues = rawCitations === undefined ? [] : Array.isArray(rawCitations) ? rawCitations : [rawCitations];
  const listed = listedValues.map(citationNumber).filter(Boolean);
  const citations = [...new Set(listed.length ? listed : inlineCitations(answer))];
  return { supported, answer, citations, listed: listedValues.length };
}
