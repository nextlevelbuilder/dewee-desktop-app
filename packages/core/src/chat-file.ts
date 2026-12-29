/**
 * Opening a file an agent linked in a chat message, through the client relay's chat file route
 * (`POST /api/client/v1/workspaces/{id}/chat/files/open`, off until
 * the server reports it on). The client sends the conversation and the file's path exactly as the agent wrote it;
 * the server checks that an agent's message in this person's own conversation delivered that
 * path and that the workspace may read the file, then answers the file's bytes. No signed link
 * or token ever reaches the page: every click asks the server again, and nothing is cached. An image
 * shown in the conversation is read over the same route, under its own smaller limit.
 *
 * This module has no imports but `chat-media`, so the web Worker checks a path and an answer
 * under the same rules as the clients without bundling the rest of the core package. The desktop
 * host applies the same rules in Rust (`auth/files.rs`), against the shared vectors in
 * `contracts/chat-file/path-vectors.json`.
 */
import { mediaFileName } from "./chat-media";

/** Largest file this client opens: 50 MiB. Every host stops reading past it. */
export const MAX_FILE_BYTES = 50 * 1024 * 1024;
/** Longest path the client sends. */
export const MAX_FILE_PATH = 1024;
/** Largest request body the web relay reads for an open: a session key and a path, with room for JSON. */
export const FILE_OPEN_BODY_MAX = 4 * 1024;

/** The only route a path may name, as the server writes it. */
const FILE_ROUTE = "/v1/files/";

/** What a path as written never holds: controls, a space, a backslash, a query or fragment mark. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are exactly what this refuses
const UNSAFE_RAW = /[\u0000-\u0020\u007f-\u009f\\?#]/;
/** A `%` that does not begin an escape of two hex digits. */
const BARE_PERCENT = /%(?![0-9A-Fa-f]{2})/;

/** What a decoded path never holds: as `UNSAFE_RAW`, but an encoded space (`%20`) is a file name's own. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are exactly what this refuses
const UNSAFE_DECODED = /[\u0000-\u001f\u007f-\u009f\\?#]/;

/** True when `s` holds no `..`, no empty segment and nothing `unsafe` matches. */
function plainPath(s: string, unsafe: RegExp): boolean {
  return !s.includes("..") && !s.includes("//") && !unsafe.test(s);
}

/**
 * Whether `path` is an agent file path the client may send as it is: a server-relative path on
 * exactly the file route (`/v1/files/…`, never `/v1/media/` or an absolute URL), at most
 * `MAX_FILE_PATH` characters, with no `..`, empty segment, backslash, query, fragment, space or
 * control character. Its percent escapes must be well formed and decode to UTF-8 that keeps all
 * of these rules and adds no `/`: an encoded slash or dot-dot could only ever name another path,
 * so it is refused rather than passed on.
 */
export function isAgentFilePath(path: unknown): path is string {
  if (typeof path !== "string" || path.length > MAX_FILE_PATH || path.length <= FILE_ROUTE.length) return false;
  if (!path.startsWith(FILE_ROUTE) || !plainPath(path, UNSAFE_RAW) || BARE_PERCENT.test(path)) return false;
  let decoded: string;
  try {
    // Throws on a lone surrogate too, which has no UTF-8 form.
    encodeURIComponent(path);
    decoded = decodeURIComponent(path);
  } catch {
    return false;
  }
  return plainPath(decoded, UNSAFE_DECODED) && decoded.split("/").length === path.split("/").length;
}

/** The sealed reference history gives a person's own attachment the server kept a copy of. */
const SENT_FILE_PATH = /^\/v1\/files\/~ref\/[^/]+\/attachment$/;

/**
 * The reference a file the person attached may be read back by (a history turn's
 * `attachments[].path`), or undefined for anything else. It opens over the same route as an
 * agent's file, under the same path rule.
 */
export function sentFilePath(path: unknown): string | undefined {
  return isAgentFilePath(path) && SENT_FILE_PATH.test(path) ? path : undefined;
}

/**
 * A server file URL as the server finds one to sign (its own pattern, which runs on past a
 * closing ` or ** and puts the token after it, whatever host comes before the path).
 * The server's `\s` is Go's, which is ASCII only (tab, newline, form feed, carriage return
 * and space), so the path runs on past a no-break space, an ideographic space or a vertical
 * tab, and so must this: JS `\s` would stop there and leave the token after it.
 */
const FILE_URL = /\/v1\/(?:files|media)\/[^\t\n\f\r )"'<>]+/g;
/** The token the server adds, and only its own characters: base64url, digits, dots and a UUID. */
const FILE_TOKEN = /([?&])ft=[\w.-]*(&?)/g;

/** `url` without its `ft` token; the rest of its query stays as written. */
export function withoutFileToken(url: string): string {
  return url.replace(FILE_TOKEN, (_, sep: string, amp: string) => (amp ? sep : ""));
}

/**
 * Text with the `ft` token taken off every server file URL in it. The server signs each such URL
 * in a message as it delivers it, wherever it is (prose, code, a link); the token opens the file
 * for whoever holds it, so this client never keeps, shows or copies it. The rest of the URL stays
 * as written. Run on whole strings, as the token can sit outside the mark that holds its path
 * (`` `/v1/files/a.pdf`?ft=... ``).
 */
export function withoutFileTokens(s: string): string {
  return s.includes("ft=") ? s.replace(FILE_URL, withoutFileToken) : s;
}

/**
 * The path a file an agent delivered may be opened by, from the path the server gave for it (a
 * stream's `media[].path`, a history turn's `media_refs[].path`), or undefined when it names no
 * file this client opens. Its token and the rest of its query and fragment come off first; the
 * path rule itself (`isAgentFilePath`) is never relaxed. A path that passes as written is kept
 * exactly so. A server that writes a file name as it is (a space, say) gets each segment after
 * the route percent-encoded once, when the path holds no `%` of its own, as the server decodes
 * a path before it compares it; anything still refused after that is no path at all.
 */
export function deliveredFilePath(raw: unknown): string | undefined {
  if (typeof raw !== "string" || raw.length > MAX_FILE_PATH * 4) return undefined;
  const bare = withoutFileTokens(raw).split(/[?#]/)[0] ?? "";
  // Checked as unknown so a refusal does not narrow `bare` away.
  if (isAgentFilePath(bare as unknown)) return bare;
  if (!bare.startsWith(FILE_ROUTE) || bare.includes("%")) return undefined;
  let encoded: string;
  try {
    encoded = FILE_ROUTE + bare.slice(FILE_ROUTE.length).split("/").map(encodeURIComponent).join("/");
  } catch {
    // A lone surrogate has no encoded form.
    return undefined;
  }
  return isAgentFilePath(encoded) ? encoded : undefined;
}

/**
 * The file name a path ends in, decoded and made safe to show or save (`mediaFileName`), or
 * `file` when it has none. Only ever called on a path `isAgentFilePath` accepted.
 */
export function agentFileBaseName(path: string): string {
  const last = path.split("/").pop() ?? "";
  try {
    return mediaFileName(decodeURIComponent(last));
  } catch {
    return mediaFileName(last);
  }
}

/**
 * File types a host shows in place, by media type: images, PDF and plain text. Nothing here runs
 * script in the page that shows it. Every other type, `text/html` and `image/svg+xml` included,
 * is only ever saved, never shown. Matched exactly on the type alone, in lower case.
 */
export const PASSIVE_FILE_TYPES: ReadonlySet<string> = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "application/pdf",
  "text/plain",
  "text/markdown",
  "text/csv",
]);

/** Extensions the desktop host opens with the system's viewer, matching `PASSIVE_FILE_TYPES`. */
export const PASSIVE_FILE_EXTENSIONS: ReadonlySet<string> = new Set(["png", "jpg", "jpeg", "gif", "webp", "pdf", "txt", "md", "csv"]);

/**
 * Largest image a conversation shows by itself: 10 MiB, as for an image a person attaches. Every
 * host stops reading past it. A larger image stays a file link, which opens up to `MAX_FILE_BYTES`.
 */
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

/**
 * Most pixels of an image a conversation shows by itself, about 160 MB once decoded. A small file
 * can hold far more, and a thumbnail is decoded without a click.
 */
export const MAX_IMAGE_PIXELS = 40_000_000;

/** File extensions of the raster images a conversation shows, for a file that came with no type. */
const IMAGE_EXTENSION = /\.(?:png|jpe?g|gif|webp)$/i;

/**
 * Whether a file an agent delivered is worth asking for as an image: its type is a passive raster
 * type (never SVG), or it came with no type and its name ends as one does. Only a hint for what
 * to ask for: the answer itself decides (`chatImageType`).
 */
export function mayBeChatImage(file: { name: string; mimeType?: string }): boolean {
  if (file.mimeType) return isRasterType(file.mimeType);
  return IMAGE_EXTENSION.test(file.name);
}

function isRasterType(type: string): boolean {
  return type.trim().toLowerCase().startsWith("image/") && isPassiveFileType(type);
}

/** The raster image type `bytes` begin as (PNG, JPEG, GIF or WebP, by signature), or undefined. */
export function rasterImageType(bytes: Uint8Array): string | undefined {
  const at = (from: number, ...sign: number[]) => sign.every((b, i) => bytes[from + i] === b);
  if (at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "image/png";
  if (at(0, 0xff, 0xd8, 0xff)) return "image/jpeg";
  // `GIF87a` or `GIF89a`.
  if (at(0, 0x47, 0x49, 0x46, 0x38) && (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61) return "image/gif";
  // `RIFF`, a length, `WEBP`.
  if (at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50)) return "image/webp";
  return undefined;
}

/** The width and height a raster image's header gives, or undefined when it gives none. */
export function rasterImageSize(bytes: Uint8Array): { width: number; height: number } | undefined {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  try {
    const size = headerSize(view, rasterImageType(bytes));
    return size && size.width > 0 && size.height > 0 ? size : undefined;
  } catch {
    // Cut short before its size: a read past the end throws.
    return undefined;
  }
}

function headerSize(view: DataView, type: string | undefined): { width: number; height: number } | undefined {
  if (type === "image/png") return { width: view.getUint32(16), height: view.getUint32(20) };
  if (type === "image/gif") return { width: view.getUint16(6, true), height: view.getUint16(8, true) };
  if (type === "image/webp") {
    const u24 = (at: number) => view.getUint16(at, true) | (view.getUint8(at + 2) << 16);
    switch (view.getUint32(12)) {
      case 0x56503820: // "VP8 "
        return { width: view.getUint16(26, true) & 0x3fff, height: view.getUint16(28, true) & 0x3fff };
      case 0x5650384c: {
        // "VP8L": two 14-bit numbers, each one less than the size.
        const bits = view.getUint32(21, true);
        return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
      }
      case 0x56503858: // "VP8X"
        return { width: u24(24) + 1, height: u24(27) + 1 };
    }
    return undefined;
  }
  if (type !== "image/jpeg") return undefined;
  // Walk the segments to the frame header, past any metadata and embedded preview.
  for (let at = 2; ; ) {
    if (view.getUint8(at) !== 0xff) return undefined;
    const marker = view.getUint8(at + 1);
    if (marker === 0xff) {
      at += 1; // Padding.
    } else if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { width: view.getUint16(at + 7), height: view.getUint16(at + 5) };
    } else if (marker === 0xda || marker === 0xd9) {
      return undefined; // The picture's data, or its end, with no frame header before it.
    } else {
      at += 2 + view.getUint16(at + 2);
    }
  }
}

/**
 * The type a host shows an answer's bytes as: the raster type the answer named, only when the
 * bytes begin as that same type; undefined for anything else (SVG, HTML, a mislabelled file),
 * which is never shown in the conversation.
 */
export function chatImageType(contentType: string | null | undefined, bytes: Uint8Array): string | undefined {
  const served = servedFileType(contentType);
  return isRasterType(served) && rasterImageType(bytes) === served ? served : undefined;
}

/** What any type outside the passive list is served as: bytes to save. */
export const DOWNLOAD_TYPE = "application/octet-stream";

/**
 * The type a host serves a file as: the passive type the answer named (text in UTF-8), or
 * `application/octet-stream` for anything else, a missing type included.
 */
export function servedFileType(contentType: string | null | undefined): string {
  const essence = (contentType ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  if (!PASSIVE_FILE_TYPES.has(essence)) return DOWNLOAD_TYPE;
  return essence.startsWith("text/") ? `${essence}; charset=utf-8` : essence;
}

/** Whether a type a host served (`servedFileType`) is one shown in place. */
export function isPassiveFileType(type: string): boolean {
  return PASSIVE_FILE_TYPES.has(type.split(";")[0]?.trim().toLowerCase() ?? "");
}

/**
 * The file name an answer's `Content-Disposition` gives (`filename*=UTF-8''…` before
 * `filename="…"`), made safe (`mediaFileName`); `fallback` when it gives none.
 */
export function dispositionFileName(disposition: string | null | undefined, fallback: string): string {
  const value = disposition ?? "";
  const star = /filename\*\s*=\s*UTF-8''([^;]+)/i.exec(value);
  if (star?.[1]) {
    try {
      return mediaFileName(decodeURIComponent(star[1].trim()));
    } catch {
      // A broken escape: try the plain form.
    }
  }
  const plain = /filename\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^;]+))/i.exec(value);
  const name = plain?.[1]?.replace(/\\(.)/g, "$1") ?? plain?.[2]?.trim();
  return name ? mediaFileName(name) : mediaFileName(fallback);
}

/**
 * A `Content-Disposition` that saves the file under `name`: `attachment`, the name in ASCII (any
 * other character, a quote and a backslash as `_`) and in full as `filename*`.
 */
export function attachmentDisposition(name: string): string {
  const safe = mediaFileName(name);
  const ascii = safe.replace(/[^\x20-\x7e]|["\\]/g, "_");
  const encoded = encodeURIComponent(safe).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

/**
 * Why opening a file failed, as the conversation explains it. Only `offline` (no answer, or a
 * server failure) is worth trying again at once; `rate-limited` says to wait.
 */
export type FileOpenFailure =
  | "denied"
  | "gone"
  | "too-large"
  | "off"
  | "offline"
  | "rate-limited"
  | "sign-in"
  | "not-saved"
  | "unexpected"
  | "other-workspace"
  | "invalid";

/**
 * The relay code both hosts give a click in a workspace the app has since left: refused before
 * any request, never sent to the workspace open now.
 */
export const FILE_OTHER_WORKSPACE = "file_other_workspace";

const isRec = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function relayCode(error: unknown): string | undefined {
  if (!isRec(error) || !isRec(error.details)) return undefined;
  const code = error.details.relayCode ?? error.details.relay_code;
  return typeof code === "string" ? code : undefined;
}

/**
 * What a failed open says, from the relay code first (the server's own reason, or the host's),
 * then the client's error code. `not_found` is what the server answers while the route is
 * switched off; `file_not_found` is a file that is gone or a link that expired. `file_not_saved`
 * is the desktop host failing to save or show a file on the device; `upstream_invalid` (web) and
 * `unexpected_answer` (desktop) an answer that is not a file, such as a redirect, which trying
 * again would not change. Anything without a known reason (no answer, a server failure) reads as
 * `offline`, which offers Try again.
 */
export function fileOpenFailure(error: unknown): FileOpenFailure {
  switch (relayCode(error)) {
    case "file_forbidden":
      return "denied";
    case "file_not_found":
      return "gone";
    case "file_too_large":
    case "request_too_large":
      return "too-large";
    case "not_found":
    case "unsupported":
    case "client_unavailable":
    case "client_api_unavailable":
      return "off";
    case "file_not_saved":
      return "not-saved";
    case "upstream_invalid":
    case "unexpected_answer":
      return "unexpected";
    case FILE_OTHER_WORKSPACE:
      return "other-workspace";
  }
  // The app's own reading of the host's answer failed: not the connection.
  if (isRec(error) && (error.clientReason === "unexpected-answer" || error.clientReason === "unreadable-answer")) return "unexpected";
  const code = isRec(error) && typeof error.code === "string" ? error.code : "";
  switch (code) {
    case "UNAUTHENTICATED":
      return "sign-in";
    case "PERMISSION_DENIED":
    case "TENANT_ACCESS_REVOKED":
      return "denied";
    case "NOT_FOUND":
      return "gone";
    case "REQUEST_TOO_LARGE":
      return "too-large";
    case "INVALID_REQUEST":
      return "invalid";
    case "RATE_LIMITED":
      return "rate-limited";
    case "NOT_IMPLEMENTED":
    case "METHOD_NOT_FOUND":
      return "off";
    default:
      return "offline";
  }
}

/** `chat.file.open` and `chat.file.image` params, checked: the open workspace, the conversation and the path as the agent wrote it. */
export interface FileOpenParams {
  workspaceId: string;
  sessionKey: string;
  path: string;
}

/** What `chat.file.open` resolves with on the web: the bytes, the name to save them under and the type they are served as. */
export interface OpenedFile {
  blob: Blob;
  filename: string;
  mimeType: string;
}
