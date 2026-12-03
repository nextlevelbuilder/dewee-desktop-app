/**
 * The typed relay allowlist: each browser route under `/bff/api/` maps to exactly one
 * upstream route of the first-party client contract (`/api/client/v1`). The upstream
 * path is built here from validated parts; nothing from the browser is forwarded as is
 * (no headers, no Origin, no cookies, no unknown body keys or query parameters).
 * Anything not in this table is refused before a token is even loaded.
 */
import {
  isMediaFileName,
  MAX_MEDIA_BYTES,
  MAX_MEDIA_FILENAME,
  MAX_MEDIA_FILES,
  MAX_MEDIA_PATH,
  MAX_MEDIA_TYPE,
  MEDIA_FORM_OVERHEAD,
} from "@dewee/core/chat-media";
import { errorResponse } from "./http";

export type RelayOperation = {
  /** Stable name for logs and tests; never includes request data. */
  name: string;
  method: "GET" | "POST";
  /** Upstream path under `/api/client/v1`, already encoded. */
  upstreamPath: string;
  /** Validated JSON body for POST operations. */
  body?: Record<string, unknown>;
  stream: boolean;
  /** Workspace list only: the browser asked to read the upstream again (`?fresh=1`), not a cached answer. */
  fresh?: boolean;
  /**
   * Chat media only: the operation carries one file. Its body is read (`readUpload`) only
   * after the session and CSRF checks passed, and is then sent as `form`.
   */
  upload?: true;
  /** The rebuilt multipart body of an upload: exactly one `file` part. */
  form?: FormData;
};

export const MAX_BODY_BYTES = 64 * 1024;
const WORKSPACE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
/** The Gateway's agent key shape (`NormalizeAgentID`). */
const AGENT_KEY = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const UUID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const CURSOR = /^\d{1,9}$/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are exactly what this refuses
const CONTROL = /[\u0000-\u001f\u007f]/;

type Field =
  | { kind: "text"; max: number; required?: boolean; pattern?: RegExp; allowEmpty?: boolean }
  | { kind: "int"; min: number; max: number; required?: boolean }
  | { kind: "cursor" }
  | { kind: "media" };

type Shape = Record<string, Field>;

const HISTORY: Shape = {
  session_key: { kind: "text", max: 512, required: true },
  cursor: { kind: "cursor" },
  limit: { kind: "int", min: 1, max: 200 },
};
const STREAM: Shape = {
  agent_key: { kind: "text", max: 64, pattern: AGENT_KEY },
  message: { kind: "text", max: 32_000, required: true, allowEmpty: true },
  session_key: { kind: "text", max: 512 },
  setup_action_id: { kind: "text", max: 36, pattern: UUID },
  media: { kind: "media" },
};
const ABORT: Shape = {
  session_key: { kind: "text", max: 512, required: true },
  run_id: { kind: "text", max: 128 },
  agent_key: { kind: "text", max: 64, pattern: AGENT_KEY },
};

/** Largest upload body: one file at the server's cap plus its multipart framing. */
export const MAX_UPLOAD_BYTES = MAX_MEDIA_BYTES + MEDIA_FORM_OVERHEAD;

const MEDIA_KEYS: ReadonlySet<string> = new Set(["path", "filename", "mime_type"]);
const boundedText = (v: unknown, max: number): v is string => typeof v === "string" && v.length > 0 && v.length <= max && !CONTROL.test(v);

/**
 * A turn's `media`: a non-empty list of at most `MAX_MEDIA_FILES` references, each exactly
 * `{path, filename, mime_type?}` within the server's bounds. The server checks each again,
 * including that the file is the member's own.
 */
function validMedia(value: unknown): boolean {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_MEDIA_FILES) return false;
  return value.every((m) => {
    if (typeof m !== "object" || m === null || Array.isArray(m)) return false;
    const ref = m as Record<string, unknown>;
    if (Object.keys(ref).some((k) => !MEDIA_KEYS.has(k))) return false;
    if (!boundedText(ref.path, MAX_MEDIA_PATH) || !boundedText(ref.filename, MAX_MEDIA_FILENAME)) return false;
    return ref.mime_type === undefined || boundedText(ref.mime_type, MAX_MEDIA_TYPE);
  });
}

/** Validates `input` against `shape`: unknown keys, wrong types and out-of-range values are refused. */
export function validateBody(input: unknown, shape: Shape): Record<string, unknown> | null {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return null;
  const obj = input as Record<string, unknown>;
  for (const key of Object.keys(obj)) if (!Object.hasOwn(shape, key)) return null;
  const out: Record<string, unknown> = {};
  for (const [key, field] of Object.entries(shape)) {
    const value = obj[key];
    if (value === undefined || value === null) {
      if ((field.kind === "text" || field.kind === "int") && field.required) return null;
      continue;
    }
    if (field.kind === "text") {
      if (typeof value !== "string" || value.length > field.max) return null;
      if (!value.length && !field.allowEmpty) return null;
      if (field.pattern && !field.pattern.test(value)) return null;
      if (key !== "message" && CONTROL.test(value)) return null;
    } else if (field.kind === "media") {
      if (!validMedia(value)) return null;
    } else if (field.kind === "int") {
      if (typeof value !== "number" || !Number.isInteger(value) || value < field.min || value > field.max) return null;
    } else {
      const text = typeof value === "number" && Number.isInteger(value) && value >= 0 ? String(value) : value;
      if (typeof text !== "string" || !CURSOR.test(text)) return null;
    }
    out[key] = value;
  }
  return out;
}

function intParam(raw: string | null, min: number, max: number): number | null | undefined {
  if (raw === null) return undefined;
  if (!/^\d{1,7}$/.test(raw)) return null;
  const n = Number(raw);
  return n >= min && n <= max ? n : null;
}

/** Sessions list query: only `agent_key`, `limit` (1-50) and `offset`, each at most once. */
function sessionsQuery(search: URLSearchParams): string | null {
  const allowed = new Set(["agent_key", "limit", "offset"]);
  const seen = new Set<string>();
  for (const key of search.keys()) {
    if (!allowed.has(key) || seen.has(key)) return null;
    seen.add(key);
  }
  const out = new URLSearchParams();
  const agent = search.get("agent_key");
  if (agent !== null) {
    if (!AGENT_KEY.test(agent)) return null;
    out.set("agent_key", agent);
  }
  const limit = intParam(search.get("limit"), 1, 50);
  const offset = intParam(search.get("offset"), 0, 1_000_000);
  if (limit === null || offset === null) return null;
  if (limit !== undefined) out.set("limit", String(limit));
  if (offset !== undefined) out.set("offset", String(offset));
  const q = out.toString();
  return q ? `?${q}` : "";
}

/** A media type as a browser names it (`type/subtype`), else none: the server detects the type from the name anyway. */
const MEDIA_TYPE = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,62}$/i;

const notFound = () => errorResponse(404, "not_found", "This operation is not available.");
const badRequest = () => errorResponse(400, "invalid_request", "The request is not valid.");
const wrongMethod = () => errorResponse(405, "method_not_allowed", "This method is not allowed here.");

/** Reads a JSON body of at most `MAX_BODY_BYTES`, or answers why it cannot. */
async function readBody(request: Request): Promise<unknown | Response> {
  const type = request.headers.get("content-type") ?? "";
  if (!/^application\/json(\s*;|$)/i.test(type)) return errorResponse(415, "unsupported_media_type", "Send JSON.");
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (declared > MAX_BODY_BYTES) return errorResponse(413, "request_too_large", "The request is too large.");
  const buf = await request.arrayBuffer();
  if (buf.byteLength > MAX_BODY_BYTES) return errorResponse(413, "request_too_large", "The request is too large.");
  try {
    return JSON.parse(new TextDecoder().decode(buf)) as unknown;
  } catch {
    return badRequest();
  }
}

/** Reads at most `max` bytes of `request`'s body, or null when it is longer. */
async function readAtMost(request: Request, max: number): Promise<Uint8Array | null> {
  const reader = request.body?.getReader();
  if (!reader) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > max) {
        void reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return out;
}

const tooLarge = () => errorResponse(413, "request_too_large", "The file is larger than 10 MB.");

/**
 * Reads a chat media upload, counting its bytes whatever length it declares, and rebuilds it:
 * the upstream gets a new form with exactly one `file` part (its name and, when well formed,
 * its type), never the browser's body as sent. Answers why when the body is not exactly one
 * non-empty file within the server's cap under a name the server accepts.
 */
export async function readUpload(request: Request): Promise<FormData | Response> {
  const type = request.headers.get("content-type") ?? "";
  const bytes = await readAtMost(request, MAX_UPLOAD_BYTES);
  if (!bytes) return tooLarge();
  let form: FormData;
  try {
    form = await new Response(bytes, { headers: { "content-type": type } }).formData();
  } catch {
    return badRequest();
  }
  const entries = [...form.entries()];
  const [only] = entries;
  if (entries.length !== 1 || !only || only[0] !== "file" || typeof only[1] === "string") return badRequest();
  const file = only[1] as File;
  if (file.size < 1) return badRequest();
  if (file.size > MAX_MEDIA_BYTES) return tooLarge();
  if (!isMediaFileName(file.name)) return badRequest();
  const out = new FormData();
  const mediaType = MEDIA_TYPE.test(file.type) ? file.type : "application/octet-stream";
  out.append("file", new File([await file.arrayBuffer()], file.name, { type: mediaType }), file.name);
  return out;
}

/**
 * Resolves a browser request under `/bff/api/` to an allowlisted operation, or the
 * error response that refuses it. `path` is the part after `/bff/api`.
 */
export async function resolveOperation(request: Request, path: string, search: URLSearchParams): Promise<RelayOperation | Response> {
  const method = request.method;
  const parts = path.split("/").slice(1);
  if (parts.some((p) => p === "")) return notFound();

  if (parts.length === 1 && (parts[0] === "me" || parts[0] === "workspaces")) {
    if (method !== "GET") return wrongMethod();
    const keys = [...search.keys()];
    // Only the workspace list takes `fresh=1`, and it is never forwarded.
    const fresh = parts[0] === "workspaces" && keys.length === 1 && keys[0] === "fresh" && search.get("fresh") === "1";
    if (keys.length && !fresh) return badRequest();
    return { name: parts[0], method: "GET", upstreamPath: `/${parts[0]}`, stream: false, ...(fresh ? { fresh } : {}) };
  }

  if (parts[0] !== "workspaces" || parts.length < 3) return notFound();
  const workspace = parts[1] ?? "";
  if (!WORKSPACE_ID.test(workspace)) return notFound();
  const base = `/workspaces/${encodeURIComponent(workspace)}`;
  const tail = parts.slice(2).join("/");

  // The capability read is advisory: the client shows or explains features from it, and every
  // route re-checks its own scope, permission and flags.
  if (tail === "agents" || tail === "capabilities") {
    if (method !== "GET") return wrongMethod();
    if ([...search.keys()].length) return badRequest();
    return { name: tail, method: "GET", upstreamPath: `${base}/${tail}`, stream: false };
  }
  if (tail === "sessions") {
    if (method !== "GET") return wrongMethod();
    const q = sessionsQuery(search);
    if (q === null) return badRequest();
    return { name: "sessions", method: "GET", upstreamPath: `${base}/sessions${q}`, stream: false };
  }

  // An upload is resolved from its headers only; its body is read once the session's checks pass.
  if (tail === "chat/media") {
    if (method !== "POST") return wrongMethod();
    if ([...search.keys()].length) return badRequest();
    const type = request.headers.get("content-type") ?? "";
    if (!/^multipart\/form-data\s*;\s*boundary=/i.test(type))
      return errorResponse(415, "unsupported_media_type", "Send the file as a form.");
    const declared = Number(request.headers.get("content-length") ?? "0");
    if (declared > MAX_UPLOAD_BYTES) return tooLarge();
    return { name: "chat.media", method: "POST", upstreamPath: `${base}/chat/media`, stream: false, upload: true };
  }

  const chat: Record<string, Shape> = { "chat/history": HISTORY, "chat/stream": STREAM, "chat/abort": ABORT };
  const shape = Object.hasOwn(chat, tail) ? chat[tail] : undefined;
  if (!shape) return notFound();
  if (method !== "POST") return wrongMethod();
  if ([...search.keys()].length) return badRequest();
  const raw = await readBody(request);
  if (raw instanceof Response) return raw;
  const body = validateBody(raw, shape);
  if (!body) return badRequest();
  if (tail === "chat/stream" && body.message === "" && body.setup_action_id === undefined) return badRequest();
  return { name: tail.replace("/", "."), method: "POST", upstreamPath: `${base}/${tail}`, body, stream: tail === "chat/stream" };
}
