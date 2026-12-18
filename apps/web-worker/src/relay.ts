/**
 * The typed relay allowlist: each browser route under `/bff/api/` maps to exactly one
 * upstream route of the first-party client contract (`/api/client/v1`). The upstream
 * path is built here from validated parts; nothing from the browser is forwarded as is
 * (no headers, no Origin, no cookies, no unknown body keys or query parameters).
 * Anything not in this table is refused before a token is even loaded.
 */

import {
  MAX_MEDIA_BYTES,
  MAX_MEDIA_FILENAME,
  MAX_MEDIA_FILES,
  MAX_MEDIA_PATH,
  MAX_MEDIA_TYPE,
  MEDIA_FORM_OVERHEAD,
} from "@dewee/core/chat-media";
import { isSessionKey, sessionKeySegment } from "@dewee/core/session-key";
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
   * Chat media only: the operation carries one file. Its body is opened (`countedUpload`) only
   * after the session and CSRF checks passed, and is then streamed upstream as `uploadBody`.
   */
  upload?: true;
  uploadBody?: CountedUpload;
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
  /** A session key under the one rule every host applies (`sessionKeySegment`). */
  | { kind: "sessionKey"; required?: boolean }
  | { kind: "media" };

type Shape = Record<string, Field>;

const HISTORY: Shape = {
  session_key: { kind: "sessionKey", required: true },
  cursor: { kind: "cursor" },
  limit: { kind: "int", min: 1, max: 200 },
};
const STREAM: Shape = {
  agent_key: { kind: "text", max: 64, pattern: AGENT_KEY },
  message: { kind: "text", max: 32_000, required: true, allowEmpty: true },
  session_key: { kind: "sessionKey" },
  setup_action_id: { kind: "text", max: 36, pattern: UUID },
  media: { kind: "media" },
};
const ABORT: Shape = {
  session_key: { kind: "sessionKey", required: true },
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
    } else if (field.kind === "sessionKey") {
      if (!isSessionKey(value)) return null;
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

const tooLarge = () => errorResponse(413, "request_too_large", "The file is larger than 10 MB.");

/** An upload body on its way upstream: the browser's form as sent, counted as it passes. */
export type CountedUpload = {
  /** The form's own content type, with its boundary. */
  type: string;
  stream: ReadableStream<Uint8Array>;
  /** True once more than `MAX_UPLOAD_BYTES` passed: the stream then ends in an error. */
  overLimit(): boolean;
  /** When bytes last moved (epoch ms): when the stream opened, then at each chunk and at its end. */
  lastMoved(): number;
};

/**
 * Opens a chat media upload as a stream that goes straight upstream, never held whole: each
 * chunk is counted as it passes, whatever length the request declared, and the stream fails
 * once the count passes `max`, so the upstream call ends without the rest. The form is the
 * browser's own; the server takes exactly one `file` part and checks its size, name and type.
 */
export function countedUpload(request: Request, max = MAX_UPLOAD_BYTES): CountedUpload | Response {
  if (!request.body) return badRequest();
  let size = 0;
  let over = false;
  let moved = Date.now();
  const stream = request.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        moved = Date.now();
        size += chunk.byteLength;
        if (size > max) {
          over = true;
          controller.error(new RangeError("The upload is larger than its limit."));
          return;
        }
        controller.enqueue(chunk);
      },
      flush() {
        moved = Date.now();
      },
    }),
  );
  return { type: request.headers.get("content-type") ?? "", stream, overLimit: () => over, lastMoved: () => moved };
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
  // Whether a conversation's run is in flight. The session key is the one segment that is not a
  // fixed name: it is decoded, checked and encoded again, so it can only ever name one session.
  if (parts.length === 5 && parts[2] === "sessions" && parts[4] === "status") {
    if (method !== "GET") return wrongMethod();
    if ([...search.keys()].length) return badRequest();
    let key: string;
    try {
      key = decodeURIComponent(parts[3] ?? "");
    } catch {
      return badRequest();
    }
    const segment = sessionKeySegment(key);
    if (!segment) return badRequest();
    return { name: "sessions.status", method: "GET", upstreamPath: `${base}/sessions/${segment}/status`, stream: false };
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

  const sources = await resolveSources(request, parts.slice(2), search, base);
  if (sources) return sources;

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

// ---- connected sources ----

/** An RFC 3339 instant, as the events read takes `from` and `to`. */
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2})$/;
const SCOPE = /^(personal|workspace)$/;
const BINDING_NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/;

const SCOPE_BODY: Shape = { scope: { kind: "text", max: 16, pattern: SCOPE } };
const PICK_BODY: Shape = {
  scope: { kind: "text", max: 16, pattern: SCOPE },
  name: { kind: "text", max: 64, required: true, pattern: BINDING_NAME },
  preset: { kind: "text", max: 16, required: true, pattern: /^(stock|orders)$/ },
};

/**
 * A read query of exactly the allowed keys, each at most once, each checked; the upstream query
 * is rebuilt from the checked values only.
 */
function sourcesQuery(search: URLSearchParams, rules: Record<string, (v: string) => boolean>, required: string[]): string | null {
  const seen = new Set<string>();
  const out = new URLSearchParams();
  for (const [key, value] of search) {
    const rule = Object.hasOwn(rules, key) ? rules[key] : undefined;
    if (!rule || seen.has(key) || !rule(value)) return null;
    seen.add(key);
    out.set(key, key === "binding" ? value.toLowerCase() : value);
  }
  if (required.some((k) => !seen.has(k))) return null;
  const q = out.toString();
  return q ? `?${q}` : "";
}

const isUuid = (v: string) => UUID.test(v);
const isInstant = (v: string) => v.length <= 40 && INSTANT.test(v);
const intIn = (min: number, max: number) => (v: string) => intParam(v, min, max) !== null;

/**
 * The connected-source routes (Google sign-in handoff and the source-agnostic reads), or null
 * when `tail` is not one of them. Google tokens never pass through here: the server answers
 * with a browser link the person opens.
 */
async function resolveSources(
  request: Request,
  tail: string[],
  search: URLSearchParams,
  base: string,
): Promise<RelayOperation | Response | null> {
  const method = request.method;
  const path = tail.join("/");
  const read = (name: string, upstream: string, q: string | null): RelayOperation | Response => {
    if (method !== "GET") return wrongMethod();
    if (q === null) return badRequest();
    return { name, method: "GET", upstreamPath: `${base}/${upstream}${q}`, stream: false };
  };
  switch (path) {
    case "sources/bindings":
      return read("sources.bindings", path, [...search.keys()].length ? null : "");
    case "sources/events":
      return read(
        "sources.events",
        path,
        sourcesQuery(search, { binding: isUuid, from: isInstant, to: isInstant, limit: intIn(1, 250) }, ["binding"]),
      );
    case "sources/rows":
      return read(
        "sources.rows",
        path,
        sourcesQuery(search, { binding: isUuid, offset: intIn(0, 1_000_000), limit: intIn(1, 1000) }, ["binding"]),
      );
    case "connectors/google":
      return read("connectors.google", path, [...search.keys()].length ? null : "");
  }
  if (tail.length === 5 && path.startsWith("connectors/google/sheets/pick/")) {
    const id = tail[4] ?? "";
    if (!UUID.test(id)) return badRequest();
    return read(
      "connectors.google.sheets.pick.status",
      `connectors/google/sheets/pick/${id.toLowerCase()}`,
      [...search.keys()].length ? null : "",
    );
  }
  const steps: Record<string, Shape> = {
    "connectors/google/confirm": SCOPE_BODY,
    "connectors/google/cancel": SCOPE_BODY,
    "connectors/google/sheets/pick": PICK_BODY,
  };
  if (path !== "connectors/google/connect" && !Object.hasOwn(steps, path)) return null;
  if (method !== "POST") return wrongMethod();
  if ([...search.keys()].length) return badRequest();
  const raw = await readBody(request);
  if (raw instanceof Response) return raw;
  let body: Record<string, unknown> | null;
  if (path === "connectors/google/connect") {
    const { products, ...rest } = (typeof raw === "object" && raw !== null && !Array.isArray(raw) ? raw : { "": 1 }) as Record<
      string,
      unknown
    >;
    body = validateBody(rest, SCOPE_BODY);
    if (body && products !== undefined) {
      const ok =
        Array.isArray(products) && products.length > 0 && products.length <= 2 && products.every((p) => p === "calendar" || p === "sheets");
      if (!ok) return badRequest();
      body.products = [...new Set(products as string[])];
    }
  } else {
    body = validateBody(raw, steps[path] as Shape);
  }
  if (!body) return badRequest();
  return { name: path.replaceAll("/", "."), method: "POST", upstreamPath: `${base}/${path}`, body, stream: false };
}
