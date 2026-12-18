/**
 * Files attached to a chat turn, through the client relay's chat media route
 * (`POST /api/client/v1/workspaces/{id}/chat/media`, then `media` on `chat/stream`).
 *
 * A file is uploaded first, on its own (`chat.media.upload`), and the server answers with an
 * opaque reference to its stored copy. The turn then names that reference. The server checks
 * every reference again when the turn runs: only the uploader's own files are accepted, and a
 * reference is only good for the next turn that uses it, so it is kept in memory only.
 *
 * The bounds below are the server's own; every relay (this module, the web BFF and the desktop
 * host) checks them again, so a file the server would refuse never leaves the device.
 */

/** Largest file the server stores: 10 MiB. */
export const MAX_MEDIA_BYTES = 10 * 1024 * 1024;
/** Most files one turn may name. */
export const MAX_MEDIA_FILES = 10;
/** Longest file name, in UTF-16 code units. */
export const MAX_MEDIA_FILENAME = 255;
/** Longest stored-file reference the server hands out. */
export const MAX_MEDIA_PATH = 1024;
/** Longest media type. */
export const MAX_MEDIA_TYPE = 127;
/** Room for the multipart framing around one file, on top of the file itself. */
export const MEDIA_FORM_OVERHEAD = 16 * 1024;

/** A stored file, as the server answered its upload. Opaque: only the server reads `path`. */
export interface MediaRef {
  path: string;
  filename: string;
  mimeType?: string;
}

/** `chat.media.upload` params: the file's bytes and the name to store it under. */
export interface MediaUpload {
  file: Blob;
  fileName: string;
}

const isRec = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are exactly what this refuses
const CONTROL = /[\u0000-\u001f\u007f]/;

const bounded = (v: unknown, max: number): v is string => typeof v === "string" && v.length > 0 && v.length <= max && !CONTROL.test(v);

/**
 * Characters a file name never keeps, the same set the desktop host refuses (`auth/media.rs`):
 * C0 and C1 controls and DEL; Unicode format characters that make a name read differently
 * from what it is (bidi marks, embeddings, overrides and isolates, the zero-width space,
 * invisible operators, the byte-order mark, soft hyphen, interlinear annotations and tags);
 * and the path separators `/` and `\`. The zero-width joiners stay: emoji and several
 * scripts need them.
 */
const NAME_UNSAFE =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are exactly what this lists
  /[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b\u200e\u200f\u202a-\u202e\u2060-\u2064\u2066-\u206f\ufeff\ufff9-\ufffb/\\]|\udb40[\udc01\udc20-\udc7f]/;
const NAME_UNSAFE_ALL = new RegExp(NAME_UNSAFE.source, "g");

/** True for a file name the server accepts and this client would send as it is. */
export function isMediaFileName(name: string): boolean {
  return (
    typeof name === "string" &&
    name.length > 0 &&
    name.length <= MAX_MEDIA_FILENAME &&
    !NAME_UNSAFE.test(name) &&
    name.trim() === name &&
    name !== "." &&
    name !== ".."
  );
}

/** The user-perceived characters of `text`, so a cut never splits an emoji, an accent or a surrogate pair. */
function graphemes(text: string): string[] {
  if (typeof Intl !== "undefined" && "Segmenter" in Intl) {
    return Array.from(new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(text), (s) => s.segment);
  }
  return Array.from(text);
}

/** `text` cut to at most `max` UTF-16 code units, on a grapheme boundary. */
function cutTo(text: string, max: number): string {
  if (text.length <= max) return text;
  let out = "";
  for (const g of graphemes(text)) {
    if (out.length + g.length > max) break;
    out += g;
  }
  return out;
}

/**
 * The name a file is uploaded under, the same on the web and on desktop: its own name with
 * every unsafe character removed (`NAME_UNSAFE`, path separators included, so only the last
 * part of a path-like name is kept), trimmed, then shortened to the server's bound on a
 * grapheme boundary with its extension kept. `file` when nothing usable is left.
 */
export function mediaFileName(name: string): string {
  const last = name.split(/[/\\]/).pop() ?? "";
  const clean = last.replace(NAME_UNSAFE_ALL, "").trim();
  if (!clean || clean === "." || clean === "..") return "file";
  if (clean.length <= MAX_MEDIA_FILENAME) return clean;
  const dot = clean.lastIndexOf(".");
  const ext = dot > 0 && clean.length - dot <= 16 ? clean.slice(dot) : "";
  const cut = cutTo(clean.slice(0, clean.length - ext.length), MAX_MEDIA_FILENAME - ext.length).trimEnd();
  return cut ? cut + ext : cutTo(clean, MAX_MEDIA_FILENAME);
}

/**
 * A file name as a message shows it: `mediaFileName`'s safe name, or empty when nothing of the
 * name is left to show (it held only characters a name never keeps), so the file can be named
 * by its kind instead of a made-up name.
 */
export function shownFileName(name: string): string {
  const clean = (name.split(/[/\\]/).pop() ?? "").replace(NAME_UNSAFE_ALL, "").trim();
  return !clean || clean === "." || clean === ".." ? "" : mediaFileName(clean);
}

/** A reference from an upload answer (`{path, filename, mime_type}`), or null when it is not one. */
export function parseMediaRef(raw: unknown): MediaRef | null {
  if (!isRec(raw) || !bounded(raw.path, MAX_MEDIA_PATH) || !bounded(raw.filename, MAX_MEDIA_FILENAME)) return null;
  const type = raw.mime_type;
  if (type !== undefined && type !== null && type !== "" && !bounded(type, MAX_MEDIA_TYPE)) return null;
  return { path: raw.path, filename: raw.filename, ...(bounded(type, MAX_MEDIA_TYPE) ? { mimeType: type } : {}) };
}

/**
 * The `media` of `chat.send` params, checked: undefined when there is none (an empty list
 * included, so a plain turn never names `media`), null when it is not a list of at most
 * `MAX_MEDIA_FILES` references within the server's bounds.
 */
export function mediaOfParams(raw: unknown): MediaRef[] | undefined | null {
  const media = isRec(raw) ? raw.media : undefined;
  if (media === undefined || media === null) return undefined;
  if (!Array.isArray(media) || media.length > MAX_MEDIA_FILES) return null;
  if (media.length === 0) return undefined;
  const out: MediaRef[] = [];
  for (const m of media) {
    if (!isRec(m) || !bounded(m.path, MAX_MEDIA_PATH) || !bounded(m.filename, MAX_MEDIA_FILENAME)) return null;
    if (m.mimeType !== undefined && !bounded(m.mimeType, MAX_MEDIA_TYPE)) return null;
    out.push({ path: m.path, filename: m.filename, ...(m.mimeType !== undefined ? { mimeType: m.mimeType } : {}) });
  }
  return out;
}

/** References as the relay's `chat/stream` body names them. */
export function mediaWire(media: readonly MediaRef[]): { path: string; filename: string; mime_type?: string }[] {
  return media.map((m) => ({ path: m.path, filename: m.filename, ...(m.mimeType ? { mime_type: m.mimeType } : {}) }));
}

/**
 * The params of `chat.media.upload`, checked: a non-empty file within `MAX_MEDIA_BYTES`
 * and a name the server accepts. Null when they are not.
 */
export function uploadOfParams(raw: unknown): MediaUpload | null {
  if (!isRec(raw)) return null;
  const { file, fileName } = raw;
  if (typeof Blob === "undefined" || !(file instanceof Blob)) return null;
  if (file.size < 1 || file.size > MAX_MEDIA_BYTES) return null;
  if (typeof fileName !== "string" || !isMediaFileName(fileName)) return null;
  return { file, fileName };
}
