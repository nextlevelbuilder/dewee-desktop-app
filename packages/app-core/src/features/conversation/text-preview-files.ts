/** Which files have a preview as plain text, and how their bytes are read for it. */

/** Most bytes of a file a preview reads: more than a screen can use, little enough to stay quick. */
export const MAX_PREVIEW_BYTES = 256 * 1024;
export const MAX_PREVIEW_ROWS = 200;
export const MAX_PREVIEW_COLUMNS = 30;

const TEXT_EXTENSION =
  /\.(?:txt|md|markdown|csv|tsv|log|json|ya?ml|toml|ini|xml|html?|svg|css|[cm]?[jt]sx?|py|go|rs|java|kt|rb|php|sh|sql|c|h|cpp|swift)$/i;

/** True when a file's type or name says it is text. HTML and SVG count: they are shown as their source. */
export function isTextPreviewable(name: string, type: string | undefined): boolean {
  const mime = type?.toLowerCase() ?? "";
  return mime.startsWith("text/") || mime === "application/json" || TEXT_EXTENSION.test(name);
}

/** The column separator of a table file, or undefined for any other file. */
export function tableSeparator(name: string, type: string | undefined): "," | "\t" | undefined {
  if (/\.tsv$/i.test(name) || type === "text/tab-separated-values") return "\t";
  return /\.csv$/i.test(name) || type === "text/csv" ? "," : undefined;
}

/** Characters that reorder how text reads are shown by their code instead. */
const BIDI_CONTROL = /[\u202a-\u202e\u2066-\u2069]/g;

export interface PreviewText {
  text: string;
  /** The file holds more than the preview read. */
  cut: boolean;
}

/** The start of `blob` as UTF-8, or null when it is not text. */
export async function readPreviewText(blob: Blob): Promise<PreviewText | null> {
  const cut = blob.size > MAX_PREVIEW_BYTES;
  const bytes = await blob.slice(0, MAX_PREVIEW_BYTES).arrayBuffer();
  let text: string;
  try {
    // `stream` holds back a character the cut split in two instead of refusing it.
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes, { stream: cut });
  } catch {
    return null;
  }
  if (text.includes("\0")) return null;
  return { text: text.replace(BIDI_CONTROL, (c) => `⟨U+${c.charCodeAt(0).toString(16).toUpperCase()}⟩`), cut };
}

/** `text` as rows of cells (quoted cells may hold the separator, quotes and line breaks), bounded. */
export function parseTable(text: string, separator: string): { rows: string[][]; cut: boolean } {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  let cut = false;
  const endCell = () => {
    if (row.length < MAX_PREVIEW_COLUMNS) row.push(cell);
    else cut = true;
    cell = "";
  };
  const endRow = () => {
    endCell();
    rows.push(row);
    row = [];
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c !== '"') cell += c;
      else if (text[i + 1] === '"') {
        cell += c;
        i++;
      } else quoted = false;
    } else if (c === '"' && cell === "") quoted = true;
    else if (c === separator) endCell();
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      endRow();
      if (rows.length === MAX_PREVIEW_ROWS) return { rows, cut: cut || i + 1 < text.length };
    } else cell += c;
  }
  if (cell !== "" || row.length > 0) endRow();
  return { rows, cut };
}
