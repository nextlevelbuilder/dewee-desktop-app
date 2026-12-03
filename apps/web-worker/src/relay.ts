/**
 * The typed relay allowlist: each browser route under `/bff/api/` maps to exactly one
 * upstream route of the first-party client contract (`/api/client/v1`). The upstream
 * path is built here from validated parts; nothing from the browser is forwarded as is
 * (no headers, no Origin, no cookies, no unknown body keys or query parameters).
 * Anything not in this table is refused before a token is even loaded.
 */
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
  | { kind: "sessionKey"; required?: boolean };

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
};
const ABORT: Shape = {
  session_key: { kind: "sessionKey", required: true },
  run_id: { kind: "text", max: 128 },
  agent_key: { kind: "text", max: 64, pattern: AGENT_KEY },
};

/** Validates `input` against `shape`: unknown keys, wrong types and out-of-range values are refused. */
export function validateBody(input: unknown, shape: Shape): Record<string, unknown> | null {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return null;
  const obj = input as Record<string, unknown>;
  for (const key of Object.keys(obj)) if (!Object.hasOwn(shape, key)) return null;
  const out: Record<string, unknown> = {};
  for (const [key, field] of Object.entries(shape)) {
    const value = obj[key];
    if (value === undefined || value === null) {
      if (field.kind !== "cursor" && field.required) return null;
      continue;
    }
    if (field.kind === "text") {
      if (typeof value !== "string" || value.length > field.max) return null;
      if (!value.length && !field.allowEmpty) return null;
      if (field.pattern && !field.pattern.test(value)) return null;
      if (key !== "message" && CONTROL.test(value)) return null;
    } else if (field.kind === "sessionKey") {
      if (!isSessionKey(value)) return null;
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
