/**
 * Search matching that forgives missing Vietnamese diacritics ("bao gia" finds "báo giá").
 * Folding keeps a 1:1 character mapping with the NFC text, so highlight ranges stay exact.
 */

const MARKS = /\p{M}/gu;

function foldChar(c: string): string {
  if (c === "đ" || c === "Đ") return "d";
  // An emoji is two code units: one private-use character stands for it, so no two emoji fold alike.
  if (c.length > 1) return String.fromCharCode(0xe000 + ((c.codePointAt(0) ?? 0) % 0x1900));
  const f = c.normalize("NFD").replace(MARKS, "").toLowerCase();
  return f.length === 1 ? f : c.toLowerCase().slice(0, 1) || c;
}

export function fold(text: string): string {
  let out = "";
  for (const c of text.normalize("NFC")) out += foldChar(c);
  return out;
}

/** Index of the folded query in the folded NFC text, or -1. */
export function findMatch(text: string, query: string): number {
  const q = fold(query.trim());
  if (!q) return -1;
  return fold(text).indexOf(q);
}

export interface Part {
  text: string;
  hit: boolean;
}

/** Splits NFC text into plain and highlighted parts for every occurrence of the query. */
export function highlight(text: string, query: string): Part[] {
  const src = [...text.normalize("NFC")];
  const q = fold(query.trim());
  if (!q) return [{ text: src.join(""), hit: false }];
  const hay = src.map(foldChar).join("");
  const parts: Part[] = [];
  let from = 0;
  for (let i = hay.indexOf(q); i !== -1; i = hay.indexOf(q, i + q.length)) {
    if (i > from) parts.push({ text: src.slice(from, i).join(""), hit: false });
    parts.push({ text: src.slice(i, i + q.length).join(""), hit: true });
    from = i + q.length;
  }
  if (from < src.length) parts.push({ text: src.slice(from).join(""), hit: false });
  return parts;
}

/** A short window of text around the first match, with ellipses where trimmed. */
export function snippet(text: string, query: string, radius = 28): string {
  const src = [...text.normalize("NFC")];
  const i = findMatch(text, query);
  if (i < 0 || src.length <= radius * 2) return src.join("");
  const start = Math.max(0, i - radius);
  const end = Math.min(src.length, i + fold(query.trim()).length + radius);
  return `${start > 0 ? "…" : ""}${src.slice(start, end).join("").trim()}${end < src.length ? "…" : ""}`;
}
