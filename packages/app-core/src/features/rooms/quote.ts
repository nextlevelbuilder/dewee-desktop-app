const LIMIT = 600;

/**
 * A quotation as Markdown, which is what the room stores. The "@" of a quoted name is split
 * from it, so quoting a request never asks that agent again.
 */
export function quoteOf(text: string): string {
  const chars = [...text.trim()];
  const kept = chars.length > LIMIT ? `${chars.slice(0, LIMIT).join("").trimEnd()}…` : chars.join("");
  return kept
    .replace(/@(?=[\p{L}\p{N}_-])/gu, "@\u2060")
    .split("\n")
    .map((line) => `> ${line}`)
    .join("\n");
}
