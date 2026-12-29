import { MAX_MEDIA_BYTES } from "@dewee/core";
import { type FormatEdit, formatEdit } from "./composer-format";
import { safeHref } from "./markdown-text";

/**
 * What the composer makes of pasted text beyond putting it in the field: an address pasted over
 * selected words links them, and a long paste can be turned into a text file.
 */

/** A paste longer than either of these is offered as a file. */
export const SNIPPET_CHARS = 2_000;
export const SNIPPET_LINES = 40;

/** A textarea keeps every line break as one `\n`, whatever the clipboard held. */
export const asTyped = (text: string) => text.replace(/\r\n?/g, "\n");

/** Lines of `text` as a reader counts them: a final line break adds none. */
export const lineCount = (text: string) => asTyped(text).replace(/\n$/, "").split("\n").length;

/** Whether `text` is long enough to offer as a file, and small enough to be one. */
export function isSnippet(text: string): boolean {
  if (!text.trim() || (text.length <= SNIPPET_CHARS && lineCount(text) <= SNIPPET_LINES)) return false;
  return new Blob([text]).size <= MAX_MEDIA_BYTES;
}

/** A name no attached file has yet: `snippet.txt`, then `snippet-2.txt`. */
export function snippetName(taken: readonly string[]): string {
  let name = "snippet.txt";
  for (let n = 2; taken.includes(name); n++) name = `snippet-${n}.txt`;
  return name;
}

/**
 * The edit for pasting `pasted` over `start`..`end`: the selected words become a link to it.
 * Null, so it pastes as usual, unless it is one web address, words are selected, and the link
 * would show (not in code, over several lines, or around a link or an address).
 */
export function pasteLinkEdit(value: string, start: number, end: number, pasted: string): FormatEdit | null {
  const url = pasted.trim();
  const picked = value.slice(start, end);
  if (!/^https?:\/\/\S+$/i.test(url) || !safeHref(url)) return null;
  if (!picked.trim() || picked.includes("\n") || /^https?:\/\/\S+$/i.test(picked.trim())) return null;
  const edit = formatEdit(value, start, end, "link");
  if (!edit) return null;
  // The link command leaves the caret where the address is missing.
  const at = edit.start - edit.from;
  if (edit.text.slice(at - 2, at + 1) !== "]()") return null;
  // A parenthesis or angle bracket would end the link early; encoded, the address is the same.
  const to = url.replace(/[()<>]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  const caret = edit.start + to.length + 1;
  return { ...edit, text: `${edit.text.slice(0, at)}${to}${edit.text.slice(at)}`, start: caret, end: caret };
}
