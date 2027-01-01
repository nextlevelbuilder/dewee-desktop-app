/**
 * The typed relay allowlist: each browser route under `/bff/api/` maps to exactly one
 * upstream route of the first-party client contract (`/api/client/v1`). The upstream
 * path is built here from validated parts; nothing from the browser is forwarded as is
 * (no headers, no Origin, no cookies, no unknown body keys or query parameters).
 * Anything not in this table is refused before a token is even loaded.
 */

import { AGENT_CHANGE_BODY_MAX, agentCreateBody, agentToolsBody, isAgentRef } from "@dewee/core/agent-change-routes";
import { FILE_OPEN_BODY_MAX, isAgentFilePath } from "@dewee/core/chat-file";
import {
  MAX_MEDIA_BYTES,
  MAX_MEDIA_FILENAME,
  MAX_MEDIA_FILES,
  MAX_MEDIA_PATH,
  MAX_MEDIA_TYPE,
  MEDIA_FORM_OVERHEAD,
} from "@dewee/core/chat-media";
import { COMPUTER_POLICY_BODY_MAX, computerPolicyChange } from "@dewee/core/computer-policy";
import { RECONNECT_BODY_MAX, RECONNECT_KEY } from "@dewee/core/connector-reconnect";
import { DEVBOX_ACTION_BODY_MAX, devboxActionBody, isDevboxAction, isDevboxId } from "@dewee/core/devbox-routes";
import { DEVICE_REVOKE_BODY_MAX, isDeviceRevokeKey, isDeviceRouteId } from "@dewee/core/device-routes";
import { KNOWLEDGE_ADD_BODY_MAX, knowledgeAddBody } from "@dewee/core/knowledge-add";
import { KNOWLEDGE_SEARCH_BODY_MAX, knowledgeSearchBody } from "@dewee/core/knowledge-search";
import { liveBody } from "@dewee/core/live";
import { isRoomBody, isRoomOperation } from "@dewee/core/room-routes";
import { isSessionKey, sessionKeySegment } from "@dewee/core/session-key";
import {
  isSetupActionId,
  isSetupListStatus,
  SETUP_RESPOND_BODY_MAX,
  SETUP_SESSION_KEY_MAX,
  setupRespondBody,
} from "@dewee/core/setup-action-routes";
import { capCreateBody, capUpdateBody, isCapId, USAGE_CAP_BODY_MAX } from "@dewee/core/usage-cap-routes";
import {
  APPROVAL_QUERY,
  approvalDecisionBody,
  approvalsQuery,
  DECISION_BODY_MAX,
  DECISION_KEY,
  interactionResolveBody,
  interactionsQuery,
  isApprovalId,
  isInteractionCaseId,
  isRunId,
  isTaskStopBody,
  isWorkUuid,
  type QueryRules,
  TASKS_QUERY,
  TEAM_TASKS_QUERY,
  TEAMS_QUERY,
  TIMELINE_QUERY,
  teamReviewBody,
  workQuery,
} from "@dewee/core/work-routes";
import { SEARCH_BODY_MAX, workspaceSearchBody } from "@dewee/core/workspace-search";
import { errorResponse } from "./http";

export type RelayOperation = {
  /** Stable name for logs and tests; never includes request data. */
  name: string;
  /** `DELETE` for the person's own Google disconnect and a spend cap; `PATCH` for a spend cap; `PUT` for the Computer Use policy. */
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  /** Upstream path under `/api/client/v1`, already encoded. */
  upstreamPath: string;
  /** Validated JSON body for POST operations. */
  body?: Record<string, unknown>;
  /** A connector reconnect, a decision, a team task review, a task stop or a device revoke only: the page's checked `Idempotency-Key`, sent upstream as that header. */
  idempotencyKey?: string;
  stream: boolean;
  /** Workspace list only: the browser asked to read the upstream again (`?fresh=1`), not a cached answer. */
  fresh?: boolean;
  /**
   * Chat media only: the operation carries one file. Its body is opened (`countedUpload`) only
   * after the session and CSRF checks passed, and is then streamed upstream as `uploadBody`.
   */
  upload?: true;
  uploadBody?: CountedUpload;
  /**
   * The chat file open only: the answer is a file's bytes, not JSON. The handler passes it on
   * only as a counted download with headers it builds itself (`fileResponse`).
   * A DevBox action: it is sent once whatever comes back, waits longer than any other call, and
   * its failures say whether the result is known (`devboxActionResponse`).
   */
  kind?: "file" | "devbox-action";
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

/** A UTC date or an RFC 3339 time, in the upstream's shape; whether it is a valid one is the Gateway's rule. */
const USAGE_TIME = /^[0-9][0-9T:.+\-Z]{0,39}$/;
const USAGE_GROUP_BY: ReadonlySet<string> = new Set(["agent", "provider", "model", "channel"]);
/** The upstream's agent id shape for a usage filter (an id, not an agent key). */
const USAGE_AGENT_ID = /^[A-Za-z0-9-]{1,64}$/;

/**
 * Usage query: only `from`, `to`, `group_by` and `agent_id`, each at most once, non-empty and
 * in the upstream's shape. The query is built again here, so nothing is forwarded as sent.
 */
const usageQuery = (search: URLSearchParams) =>
  strictQuery(search, {
    from: (v) => USAGE_TIME.test(v),
    to: (v) => USAGE_TIME.test(v),
    group_by: (v) => USAGE_GROUP_BY.has(v),
    agent_id: (v) => USAGE_AGENT_ID.test(v),
  });

/**
 * Rebuilds a query from the allowed keys only, each at most once and in its shape, so nothing
 * is forwarded as sent; null refuses the request.
 */
function strictQuery(search: URLSearchParams, rules: Record<string, (v: string) => boolean>): string | null {
  const out = new URLSearchParams();
  for (const [key, value] of search) {
    const valid = Object.hasOwn(rules, key) ? rules[key] : undefined;
    if (!valid || out.has(key) || !valid(value)) return null;
    out.set(key, value);
  }
  const q = out.toString();
  return q ? `?${q}` : "";
}

/** A whole number in the upstream's shape (`^\d{1,6}$`) within `min`..`max`. */
const wholeIn = (min: number, max: number) => (v: string) => /^\d{1,6}$/.test(v) && Number(v) >= min && Number(v) <= max;

/** A Knowledge Base document id: a UUID, as the upstream takes it; anything else names no document. */
const KNOWLEDGE_DOCUMENT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Document list query, as the upstream accepts it: `filter` (empty, `shared`, `team` or
 * `personal`), `limit` 1 to 100 and the upstream's opaque `cursor` (never decoded here).
 */
const knowledgeDocumentsQuery = (search: URLSearchParams) =>
  strictQuery(search, {
    filter: (v) => v === "" || v === "shared" || v === "team" || v === "personal",
    limit: wholeIn(1, 100),
    cursor: (v) => /^[A-Za-z0-9_-]{1,128}$/.test(v),
  });

/** Knowledge graph entities query, as the upstream accepts it: `query` (at most 200 characters once trimmed) and `limit` 1 to 500. */
const knowledgeEntitiesQuery = (search: URLSearchParams) =>
  strictQuery(search, {
    query: (v) => Array.from(v.trim()).length <= 200,
    limit: wholeIn(1, 500),
  });

/** An activity time bound as the upstream takes it: a UTC date, or an RFC 3339 time with its offset. */
const ACTIVITY_DATE = /^\d{4}-\d{2}-\d{2}$/;
const ACTIVITY_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;
const ACTIVITY_OUTCOMES: ReadonlySet<string> = new Set(["succeeded", "failed", "denied", "unknown"]);

/**
 * The whole second an activity bound stands for, as the upstream reads it: a date covers its
 * whole UTC day, and both bounds are compared at whole-second precision. NaN: not a bound.
 */
function activityBound(v: string, edge: "start" | "end"): number {
  if (v.length > 40) return Number.NaN;
  const ms = ACTIVITY_DATE.test(v)
    ? Date.parse(`${v}T${edge === "start" ? "00:00:00" : "23:59:59"}Z`)
    : ACTIVITY_INSTANT.test(v)
      ? Date.parse(v)
      : Number.NaN;
  return Math.floor(ms / 1000);
}

/**
 * Activity query, as the upstream accepts it: `from`/`to` a date or an RFC 3339 time (at most 40
 * characters, `from` not after `to`), `outcome` one of the four outcomes, `actor` 1 to 128
 * characters without a control character, `action` `^[A-Za-z0-9_.:-]{1,128}$`, the upstream's
 * opaque `cursor` (`^[A-Za-z0-9_-]{1,200}$`, never decoded here) and `limit` 1 to 100. Each is
 * non-empty: the upstream reads an empty value as absent, so it is refused here rather than sent.
 */
function activityQuery(search: URLSearchParams): string | null {
  const q = strictQuery(search, {
    from: (v) => Number.isFinite(activityBound(v, "start")),
    to: (v) => Number.isFinite(activityBound(v, "end")),
    outcome: (v) => ACTIVITY_OUTCOMES.has(v),
    // The upstream reads a value that is only whitespace as absent: refused here instead.
    actor: (v) => /^[^\p{Cc}]{1,128}$/u.test(v) && v.trim() !== "",
    action: (v) => /^[A-Za-z0-9_.:-]{1,128}$/.test(v),
    cursor: (v) => /^[A-Za-z0-9_-]{1,200}$/.test(v),
    limit: (v) => /^\d{1,3}$/.test(v) && Number(v) >= 1 && Number(v) <= 100,
  });
  const from = search.get("from");
  const to = search.get("to");
  if (q !== null && from !== null && to !== null && activityBound(from, "start") > activityBound(to, "end")) return null;
  return q;
}

/** A trace id as the upstream takes it: a UUID, any case; anything else names none. */
const TRACE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A connector id as the upstream takes it: `mcp_<uuid>` or `channel_<uuid>`; anything else names none. */
const CONNECTOR_ID = /^(mcp|channel)_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Installed inventory query: exactly one `kind`, `skill` or `package`, as the upstream requires. */
function installedQuery(search: URLSearchParams): string | null {
  if (!search.has("kind")) return null;
  return strictQuery(search, { kind: (v) => v === "skill" || v === "package" });
}

const notFound = () => errorResponse(404, "not_found", "This operation is not available.");
const badRequest = () => errorResponse(400, "invalid_request", "The request is not valid.");
const wrongMethod = () => errorResponse(405, "method_not_allowed", "This method is not allowed here.");

/** Reads a JSON body of at most `max` bytes (`MAX_BODY_BYTES` unless the route takes less), or answers why it cannot. */
async function readBody(request: Request, max = MAX_BODY_BYTES): Promise<unknown | Response> {
  const type = request.headers.get("content-type") ?? "";
  if (!/^application\/json(\s*;|$)/i.test(type)) return errorResponse(415, "unsupported_media_type", "Send JSON.");
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (declared > max) return errorResponse(413, "request_too_large", "The request is too large.");
  const buf = await request.arrayBuffer();
  if (buf.byteLength > max) return errorResponse(413, "request_too_large", "The request is too large.");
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
  // A POST of `agents` creates one (`agentChangeOperation`).
  if ((tail === "agents" && method !== "POST") || tail === "capabilities") {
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

  // The usage group: reads only. Spend caps are an owner-or-admin read; the upstream refuses
  // everyone else, and every one of the three re-checks its scope, permission and flag.
  if (tail === "usage") {
    if (method !== "GET") return wrongMethod();
    const q = usageQuery(search);
    if (q === null) return badRequest();
    return { name: "usage", method: "GET", upstreamPath: `${base}/usage${q}`, stream: false };
  }
  // Spend cap writes (`@dewee/core/usage-cap-routes`): one cap created, changed or deleted, its
  // body built again from the known fields. The server re-checks the scope, the flag and the role.
  if (tail === "usage/caps" && method === "POST") {
    if ([...search.keys()].length) return badRequest();
    const raw = await readBody(request, USAGE_CAP_BODY_MAX);
    if (raw instanceof Response) return raw;
    const body = capCreateBody(raw);
    if (!body) return badRequest();
    return { name: "usage.caps.create", method: "POST", upstreamPath: `${base}/usage/caps`, body: { ...body }, stream: false };
  }
  if (parts.length === 5 && parts[2] === "usage" && parts[3] === "caps") {
    if (method !== "PATCH" && method !== "DELETE") return wrongMethod();
    if ([...search.keys()].length) return badRequest();
    const id = segment(parts[4], isCapId);
    if (id === null) return badRequest();
    const upstreamPath = `${base}/usage/caps/${id}`;
    if (method === "DELETE") return { name: "usage.caps.delete", method, upstreamPath, stream: false };
    const raw = await readBody(request, USAGE_CAP_BODY_MAX);
    if (raw instanceof Response) return raw;
    const body = capUpdateBody(raw);
    if (!body) return badRequest();
    return { name: "usage.caps.update", method, upstreamPath, body: { ...body }, stream: false };
  }
  // The workspace's Computer Use policy (`@dewee/core/computer-policy`). A change is built again
  // from the known fields; the server re-checks the scope and the owner or admin role.
  if (tail === "computer/policy") {
    if (method !== "GET" && method !== "PUT") return wrongMethod();
    if ([...search.keys()].length) return badRequest();
    const upstreamPath = `${base}/computer/policy`;
    if (method === "GET") return { name: "computer.policy.get", method, upstreamPath, stream: false };
    const raw = await readBody(request, COMPUTER_POLICY_BODY_MAX);
    if (raw instanceof Response) return raw;
    const body = computerPolicyChange(raw);
    if (!body) return badRequest();
    return { name: "computer.policy.set", method, upstreamPath, body: { ...body }, stream: false };
  }
  if (tail === "usage/quota" || tail === "usage/caps") {
    if (method !== "GET") return wrongMethod();
    if ([...search.keys()].length) return badRequest();
    return { name: tail.replace("/", "."), method: "GET", upstreamPath: `${base}/${tail}`, stream: false };
  }

  // Adding one text document: a side effect under the person's key, its body built again from
  // exactly the four fields.
  if (tail === "knowledge/documents" && method === "POST") {
    if ([...search.keys()].length) return badRequest();
    const key = request.headers.get("idempotency-key");
    if (key === null || !DECISION_KEY.test(key)) return badRequest();
    const raw = await readBody(request, KNOWLEDGE_ADD_BODY_MAX);
    if (raw instanceof Response) return raw;
    const body = knowledgeAddBody(raw);
    if (!body) return badRequest();
    return {
      name: "knowledge.document.create",
      method: "POST",
      upstreamPath: `${base}/knowledge/documents`,
      body: { ...body },
      idempotencyKey: key,
      stream: false,
    };
  }

  // The knowledge group's reads. Every one re-checks its scope, permission, the document
  // read rule and the flag upstream.
  if (tail === "knowledge/documents" || tail === "knowledge/entities") {
    if (method !== "GET") return wrongMethod();
    const q = tail === "knowledge/documents" ? knowledgeDocumentsQuery(search) : knowledgeEntitiesQuery(search);
    if (q === null) return badRequest();
    return { name: tail.replace("/", "."), method: "GET", upstreamPath: `${base}/${tail}${q}`, stream: false };
  }
  // One document. Its id is the one segment that is not a fixed name: decoded once, checked as
  // a UUID and encoded again, so it can only ever name one document.
  if (parts.length === 5 && parts[2] === "knowledge" && parts[3] === "documents") {
    if (method !== "GET") return wrongMethod();
    if ([...search.keys()].length) return badRequest();
    let id: string;
    try {
      id = decodeURIComponent(parts[4] ?? "");
    } catch {
      return badRequest();
    }
    if (!KNOWLEDGE_DOCUMENT_ID.test(id)) return badRequest();
    return {
      name: "knowledge.document",
      method: "GET",
      upstreamPath: `${base}/knowledge/documents/${encodeURIComponent(id)}`,
      stream: false,
    };
  }

  // The knowledge search: a read the upstream serves as a POST, so the query stays out of URLs
  // and logs. It is the group's only POST. Its body is read up to `KNOWLEDGE_SEARCH_BODY_MAX`
  // bytes (the upstream's own cap), checked under the one rule every host applies
  // (`knowledgeSearchBody`: `{query, limit?}` and nothing else) and built again, so nothing is
  // forwarded as sent. The session, origin and CSRF checks of every POST apply to it as well.
  if (tail === "knowledge/search") {
    if (method !== "POST") return wrongMethod();
    if ([...search.keys()].length) return badRequest();
    const raw = await readBody(request, KNOWLEDGE_SEARCH_BODY_MAX);
    if (raw instanceof Response) return raw;
    const body = knowledgeSearchBody(raw);
    if (!body) return badRequest();
    return { name: "knowledge.search", method: "POST", upstreamPath: `${base}/knowledge/search`, body: { ...body }, stream: false };
  }

  // The workspace search: one read across knowledge, the person's own tasks, team tasks and
  // agents, served as a POST so the query stays out of URLs and logs. Its body is read up to
  // `SEARCH_BODY_MAX` bytes (the upstream's own cap), checked under the one rule every host applies
  // (`workspaceSearchBody`: `{q, scopes?, limit?, cursor?}` and nothing else) and built again, so
  // nothing is forwarded as sent. The upstream decides every section from this sign-in's scopes and
  // the member's permissions. The session, origin and CSRF checks of every POST apply to it as well.
  if (tail === "search") {
    if (method !== "POST") return wrongMethod();
    if ([...search.keys()].length) return badRequest();
    const raw = await readBody(request, SEARCH_BODY_MAX);
    if (raw instanceof Response) return raw;
    const body = workspaceSearchBody(raw);
    if (!body) return badRequest();
    return { name: "search", method: "POST", upstreamPath: `${base}/search`, body: { ...body }, stream: false };
  }

  // The activity group: the workspace activity feed and the trace behind one of its rows, both
  // reads. The upstream re-checks its scope, the Activity (or Traces) surface rule, its
  // permission and the flag.
  if (tail === "activity") {
    if (method !== "GET") return wrongMethod();
    const q = activityQuery(search);
    if (q === null) return badRequest();
    return { name: "activity", method: "GET", upstreamPath: `${base}/activity${q}`, stream: false };
  }
  // One trace. Its id is decoded once, checked as a UUID (never trimmed: a value with any space
  // around it is not a trace id) and encoded again, so it can only ever name one trace.
  if (parts.length === 4 && parts[2] === "traces") {
    if (method !== "GET") return wrongMethod();
    if ([...search.keys()].length) return badRequest();
    let id: string;
    try {
      id = decodeURIComponent(parts[3] ?? "");
    } catch {
      return badRequest();
    }
    if (!TRACE_ID.test(id)) return badRequest();
    return { name: "trace", method: "GET", upstreamPath: `${base}/traces/${encodeURIComponent(id)}`, stream: false };
  }

  // Connected sources first: `connectors/google` is a fixed route, never a connector id.
  const sources = await resolveSources(request, parts.slice(2), search, base);
  if (sources) return sources;
  // The connectors group: its reads, and the reconnect below. Every other path under a connector
  // answers 404.
  if (tail === "connectors") {
    if (method !== "GET") return wrongMethod();
    if ([...search.keys()].length) return badRequest();
    return { name: "connectors", method: "GET", upstreamPath: `${base}/connectors`, stream: false };
  }
  // One connector. Its id is decoded once, checked and encoded again, so it names one connector.
  if (parts.length === 4 && parts[2] === "connectors") {
    if (method !== "GET") return wrongMethod();
    if ([...search.keys()].length) return badRequest();
    let id: string;
    try {
      id = decodeURIComponent(parts[3] ?? "");
    } catch {
      return badRequest();
    }
    if (!CONNECTOR_ID.test(id)) return badRequest();
    return { name: "connector", method: "GET", upstreamPath: `${base}/connectors/${encodeURIComponent(id)}`, stream: false };
  }
  // Reconnecting one connector: the group's only POST, and a side effect (the upstream writes an
  // audit row and answers a link to the Dewee console; it starts no OAuth flow and returns no
  // token). The id is decoded once, checked (never trimmed) and encoded again. The page's
  // `Idempotency-Key` must be a UUID (`RECONNECT_KEY`) and is the only header passed on; the body
  // must be `{}` and nothing else, and `{}` is what is forwarded. The session, origin and CSRF
  // checks of every POST apply. The answer's link is checked before it reaches the page
  // (`reconnectHandoff`, in the handler).
  if (parts.length === 5 && parts[2] === "connectors" && parts[4] === "reconnect") {
    if (method !== "POST") return wrongMethod();
    if ([...search.keys()].length) return badRequest();
    let id: string;
    try {
      id = decodeURIComponent(parts[3] ?? "");
    } catch {
      return badRequest();
    }
    if (!CONNECTOR_ID.test(id)) return badRequest();
    const key = request.headers.get("idempotency-key");
    if (key === null || !RECONNECT_KEY.test(key)) return badRequest();
    const raw = await readBody(request, RECONNECT_BODY_MAX);
    if (raw instanceof Response) return raw;
    if (typeof raw !== "object" || raw === null || Array.isArray(raw) || Object.keys(raw).length) return badRequest();
    return {
      name: "connector.reconnect",
      method: "POST",
      upstreamPath: `${base}/connectors/${encodeURIComponent(id)}/reconnect`,
      body: {},
      idempotencyKey: key,
      stream: false,
    };
  }
  // The work group: approvals, the person's own tasks, team tasks and run timelines.
  const work = await workOperation(request, parts, base, search);
  if (work) return work;
  // The devices group: the person's own devices and the grants on them.
  const devices = await deviceOperation(request, parts, base, search);
  if (devices) return devices;
  // The DevBox reads: the boxes this person may read and one box's recent tasks.
  const devboxes = await devboxOperation(request, parts, base, search);
  if (devboxes) return devboxes;
  // The setup action cards of one conversation, and answering one of them.
  if (parts[2] === "rooms") {
    const op = parts[3] ?? "";
    if (parts.length !== 4 || !isRoomOperation(op) || search.size) return badRequest();
    if (method !== "POST") return wrongMethod();
    const body = await readBody(request, 384 * 1024);
    if (body instanceof Response) return body;
    if (!isRoomBody(op, body)) return badRequest();
    return { name: `collab.${op}`, method: "POST", upstreamPath: `${base}/rooms/${op}`, body, stream: false };
  }
  const agents = await agentChangeOperation(request, parts, base, search);
  if (agents) return agents;
  const actions = await setupActionOperation(request, parts, base, search);
  if (actions) return actions;

  // The installed skills or packages; the upstream also checks the asked kind's own permission.
  if (tail === "installed") {
    if (method !== "GET") return wrongMethod();
    const q = installedQuery(search);
    if (q === null) return badRequest();
    return { name: "installed", method: "GET", upstreamPath: `${base}/installed${q}`, stream: false };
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

  // PROPOSAL until the upstream route ships: open a file an agent linked in this person's own
  // conversation. The body must be exactly `{session_key, path}`: the key under the one session
  // key rule and the path under the one agent file path rule (`isAgentFilePath`), both required
  // and forwarded as written, so it can only ever name a file on the file route. The session,
  // origin and CSRF checks of every POST apply. The answer is a file, which the handler passes on
  // only as a download it builds itself (`fileResponse`).
  if (tail === "chat/files/open") {
    if (method !== "POST") return wrongMethod();
    if ([...search.keys()].length) return badRequest();
    const raw = await readBody(request, FILE_OPEN_BODY_MAX);
    if (raw instanceof Response) return raw;
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return badRequest();
    const fields = raw as Record<string, unknown>;
    if (Object.keys(fields).some((k) => k !== "session_key" && k !== "path")) return badRequest();
    if (!isSessionKey(fields.session_key) || !isAgentFilePath(fields.path)) return badRequest();
    return {
      name: "chat.file.open",
      method: "POST",
      upstreamPath: `${base}/chat/files/open`,
      body: { session_key: fields.session_key, path: fields.path },
      stream: false,
      kind: "file",
    };
  }

  if (tail === "live/start" || tail === "live/status" || tail === "live/stop") {
    if (method !== "POST") return wrongMethod();
    if ([...search.keys()].length) return badRequest();
    const raw = await readBody(request, 4096);
    if (raw instanceof Response) return raw;
    const name = tail === "live/start" ? "live.start" : tail === "live/status" ? "live.status" : "live.stop";
    const body = liveBody(name, raw);
    if (!body) return badRequest();
    return { name, method: "POST", upstreamPath: `${base}/${tail}`, body, stream: false };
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

// ---- connected sources ----

/** An RFC 3339 instant, as the events read takes `from` and `to`. */
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2})$/;
const BINDING_NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/**
 * The client only ever acts on the person's own (personal) connection, and the relay sets that
 * scope itself: confirm and cancel take an empty body, connect takes only `products`, and a pick
 * only its name and preset.
 */
const EMPTY_BODY: Shape = {};
const PICK_BODY: Shape = {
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
      // DELETE removes the person's own connection; the relay names the personal scope upstream.
      if (method === "DELETE") {
        if ([...search.keys()].length) return badRequest();
        return { name: "connectors.google.disconnect", method: "DELETE", upstreamPath: `${base}/${path}`, stream: false };
      }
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
    "connectors/google/confirm": EMPTY_BODY,
    "connectors/google/cancel": EMPTY_BODY,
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
    body = validateBody(rest, EMPTY_BODY);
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

/** A path segment decoded once and checked, or null; it is encoded again where it is used. */
function segment(raw: string | undefined, valid: (v: string) => boolean): string | null {
  try {
    const v = decodeURIComponent(raw ?? "");
    return valid(v) ? v : null;
  } catch {
    return null;
  }
}

/**
 * The devices group's four routes (`@dewee/core/device-routes`), or undefined when `parts` names
 * none of them. The reads take no query. A revoke is a side effect under the rule of the connector
 * reconnect: the id is decoded once, checked as a UUID (never trimmed) and encoded again; the
 * page's `Idempotency-Key` must be a UUID and is the only header passed on; the body must be `{}`
 * and `{}` is what is forwarded. `devices/grants` is the grants read, never a device id. The
 * session, origin and CSRF checks of every POST apply, and a revoke is never sent again on its own.
 */
async function deviceOperation(
  request: Request,
  parts: string[],
  base: string,
  search: URLSearchParams,
): Promise<RelayOperation | Response | undefined> {
  if (parts[2] !== "devices") return undefined;
  const rest = parts.slice(3);
  const grants = rest[0] === "grants";
  const read = rest.length === 0 || (grants && rest.length === 1);
  if (read) {
    if (request.method !== "GET") return wrongMethod();
    if ([...search.keys()].length) return badRequest();
    return grants
      ? { name: "device.grants", method: "GET", upstreamPath: `${base}/devices/grants`, stream: false }
      : { name: "devices", method: "GET", upstreamPath: `${base}/devices`, stream: false };
  }
  const [raw, action, ...more] = grants ? rest.slice(1) : rest;
  if (action !== "revoke" || more.length) return undefined;
  if (request.method !== "POST") return wrongMethod();
  if ([...search.keys()].length) return badRequest();
  const id = segment(raw, isDeviceRouteId);
  if (id === null) return badRequest();
  const key = request.headers.get("idempotency-key");
  if (!isDeviceRevokeKey(key)) return badRequest();
  const body = await readBody(request, DEVICE_REVOKE_BODY_MAX);
  if (body instanceof Response) return body;
  if (typeof body !== "object" || body === null || Array.isArray(body) || Object.keys(body).length) return badRequest();
  return {
    name: grants ? "device.grant.revoke" : "device.revoke",
    method: "POST",
    upstreamPath: `${base}/devices/${grants ? "grants/" : ""}${encodeURIComponent(id)}/revoke`,
    body: {},
    idempotencyKey: key,
    stream: false,
  };
}

/**
 * The DevBox routes (`@dewee/core/devbox-routes`), or undefined when `parts` names none: two reads,
 * and one action per box (wake, sleep, stop). None takes a query. The id is decoded once, checked
 * as a UUID (never trimmed) and encoded again as one upstream path segment. An action's body is
 * built again from its two fields; `interrupt_tasks` is passed on only when the page sent it. The
 * session, origin and CSRF checks of every POST apply, and an action is never sent again here.
 */
async function devboxOperation(
  request: Request,
  parts: string[],
  base: string,
  search: URLSearchParams,
): Promise<RelayOperation | Response | undefined> {
  if (parts[2] !== "devboxes") return undefined;
  const [raw, child, ...more] = parts.slice(3);
  const action = isDevboxAction(child) ? child : undefined;
  if (raw !== undefined && ((child !== "tasks" && !action) || more.length)) return undefined;
  if (request.method !== (action ? "POST" : "GET")) return wrongMethod();
  if ([...search.keys()].length) return badRequest();
  if (raw === undefined) return { name: "devboxes", method: "GET", upstreamPath: `${base}/devboxes`, stream: false };
  const id = segment(raw, isDevboxId);
  if (id === null) return badRequest();
  const path = `${base}/devboxes/${encodeURIComponent(id)}`;
  if (!action) return { name: "devbox.tasks", method: "GET", upstreamPath: `${path}/tasks`, stream: false };
  const sent = await readBody(request, DEVBOX_ACTION_BODY_MAX);
  if (sent instanceof Response) return sent;
  const body = devboxActionBody(action, sent);
  if (!body) return badRequest();
  return {
    name: `devbox.${action}`,
    method: "POST",
    upstreamPath: `${path}/${action}`,
    body: { ...body },
    stream: false,
    kind: "devbox-action",
  };
}

/**
 * The agent change routes (`@dewee/core/agent-change-routes`), or undefined when `parts` names
 * neither: a create (`POST agents`) and a change of tool rules (`POST agents/{agent}/tools`). The
 * agent is decoded once, checked and encoded again, the body is rebuilt from its known fields and
 * the person's UUID key is the only header passed on. The session, origin and CSRF checks of every
 * POST apply, and nothing is sent again on its own.
 */
async function agentChangeOperation(
  request: Request,
  parts: string[],
  base: string,
  search: URLSearchParams,
): Promise<RelayOperation | Response | undefined> {
  if (parts[2] !== "agents" || request.method === "GET") return undefined;
  const create = parts.length === 3;
  if (!create && !(parts.length === 5 && parts[4] === "tools")) return undefined;
  if (request.method !== "POST") return wrongMethod();
  if ([...search.keys()].length) return badRequest();
  const agent = create ? "" : segment(parts[3], isAgentRef);
  if (agent === null) return badRequest();
  const key = request.headers.get("idempotency-key");
  if (key === null || !DECISION_KEY.test(key)) return badRequest();
  const raw = await readBody(request, AGENT_CHANGE_BODY_MAX);
  if (raw instanceof Response) return raw;
  const body = create ? agentCreateBody(raw) : agentToolsBody(raw);
  if (!body) return badRequest();
  return {
    name: create ? "agents.create" : "agents.tools.write",
    method: "POST",
    upstreamPath: create ? `${base}/agents` : `${base}/agents/${encodeURIComponent(agent)}/tools`,
    body: { ...body },
    idempotencyKey: key,
    stream: false,
  };
}

/**
 * The setup action cards' two routes (`@dewee/core/setup-action-routes`), or undefined when
 * `parts` names neither. The list always names one conversation (`session_key`, under the one
 * session key rule) and at most `status=pending` or `resolved`; its query is built again. An answer is a side
 * effect: the id is decoded once, checked as a UUID and encoded again, and the body is rebuilt as
 * `{response}` from the fields an answer can have, so a secret has no field to travel in and is
 * refused here. The upstream takes no key for it: the same answer again gets the stored outcome.
 * The session, origin and CSRF checks of every POST apply, and an answer is never sent again on
 * its own.
 */
async function setupActionOperation(
  request: Request,
  parts: string[],
  base: string,
  search: URLSearchParams,
): Promise<RelayOperation | Response | undefined> {
  if (parts[2] !== "actions") return undefined;
  if (parts.length === 3) {
    if (request.method !== "GET") return wrongMethod();
    const keys = [...search.keys()];
    const session = search.get("session_key");
    const status = search.get("status");
    if (new Set(keys).size !== keys.length || keys.some((k) => k !== "session_key" && k !== "status")) return badRequest();
    if (!isSessionKey(session) || session.length > SETUP_SESSION_KEY_MAX) return badRequest();
    if (status !== null && !isSetupListStatus(status)) return badRequest();
    const query = new URLSearchParams({ session_key: session, ...(status ? { status } : {}) });
    return { name: "setup.actions", method: "GET", upstreamPath: `${base}/actions?${query}`, stream: false };
  }
  if (parts.length !== 5 || parts[4] !== "respond") return undefined;
  if (request.method !== "POST") return wrongMethod();
  if ([...search.keys()].length) return badRequest();
  const id = segment(parts[3], isSetupActionId);
  if (id === null) return badRequest();
  const raw = await readBody(request, SETUP_RESPOND_BODY_MAX);
  if (raw instanceof Response) return raw;
  const body = setupRespondBody(raw);
  if (!body) return badRequest();
  return {
    name: "setup.action.respond",
    method: "POST",
    upstreamPath: `${base}/actions/${encodeURIComponent(id)}/respond`,
    body,
    stream: false,
  };
}

/** A read of the work group: GET only, its query rebuilt under `rules`. */
function workRead(method: string, search: URLSearchParams, rules: QueryRules, name: string, path: string): RelayOperation | Response {
  if (method !== "GET") return wrongMethod();
  const q = workQuery(search.entries(), rules);
  if (q === null) return badRequest();
  return { name, method: "GET", upstreamPath: `${path}${q}`, stream: false };
}

/**
 * One side effect of the work group: a POST with no query, under the person's one UUID key (the
 * only header passed on), whose body `rebuild` takes or refuses.
 */
async function workAction(
  request: Request,
  search: URLSearchParams,
  name: string,
  upstreamPath: string,
  rebuild: (raw: unknown) => object | null,
): Promise<RelayOperation | Response> {
  if (request.method !== "POST") return wrongMethod();
  if ([...search.keys()].length) return badRequest();
  const key = request.headers.get("idempotency-key");
  if (key === null || !DECISION_KEY.test(key)) return badRequest();
  const raw = await readBody(request, DECISION_BODY_MAX);
  if (raw instanceof Response) return raw;
  const body = rebuild(raw);
  if (!body) return badRequest();
  return { name, method: "POST", upstreamPath, body: { ...body }, idempotencyKey: key, stream: false };
}

/**
 * The work group's routes (`@dewee/core/work-routes`), or undefined when `parts` names none of
 * them. Every id is decoded once, checked (never trimmed) and encoded again, so it names one
 * resource. The group writes only a decision, a review and a stop. A decision's `Idempotency-Key`
 * must be a UUID and is the only header passed on, and its body is rebuilt as `{command_hash, reason?}`, or as `{reason?}`
 * for a workflow approval the client named (`approval_type`), which the Gateway serves without a
 * hash; the type is checked and never forwarded (`approvalDecisionBody`). An approval is named by
 * the id the client sends, which is its row id whenever the client has one. An interaction case
 * decision follows the same key rule, its body rebuilt as `{decision, expected_action_hash,
 * response?}` (`interactionResolveBody`). So do the review of a team task, rebuilt as `{comment?}`
 * to approve or `{reason?}` to reject (`teamReviewBody`), and the stop of the person's own task,
 * whose body must be empty (`isTaskStopBody`). The session, origin and CSRF checks of every POST
 * apply.
 */
async function workOperation(
  request: Request,
  parts: string[],
  base: string,
  search: URLSearchParams,
): Promise<RelayOperation | Response | undefined> {
  const method = request.method;
  const [, , group, id, sub, subId, action] = parts;
  if (group === "approvals") {
    if (parts.length === 3) {
      // A decided status is relayed only for the person's own approvals (`approvalsQuery`).
      if (method !== "GET") return wrongMethod();
      const q = approvalsQuery(search.entries());
      if (q === null) return badRequest();
      return { name: "approvals", method: "GET", upstreamPath: `${base}/approvals${q}`, stream: false };
    }
    const approval = segment(id, isApprovalId);
    if (approval === null) return parts.length <= 5 ? badRequest() : undefined;
    const path = `${base}/approvals/${encodeURIComponent(approval)}`;
    if (parts.length === 4) return workRead(method, search, APPROVAL_QUERY, "approval", path);
    if (parts.length !== 5 || (sub !== "approve" && sub !== "deny")) return undefined;
    if (method !== "POST") return wrongMethod();
    if ([...search.keys()].length) return badRequest();
    const key = request.headers.get("idempotency-key");
    if (key === null || !DECISION_KEY.test(key)) return badRequest();
    const raw = await readBody(request, DECISION_BODY_MAX);
    if (raw instanceof Response) return raw;
    const body = approvalDecisionBody(sub, raw);
    if (!body) return badRequest();
    return {
      name: `approval.${sub}`,
      method: "POST",
      upstreamPath: `${path}/${sub}`,
      body: { ...body },
      idempotencyKey: key,
      stream: false,
    };
  }
  if (group === "tasks") {
    if (parts.length === 3) return workRead(method, search, TASKS_QUERY, "tasks", `${base}/tasks`);
    if (parts.length > 5 || (parts.length === 5 && sub !== "stop")) return undefined;
    const task = segment(id, isWorkUuid);
    if (task === null) return badRequest();
    const path = `${base}/tasks/${encodeURIComponent(task)}`;
    if (parts.length === 4) return workRead(method, search, {}, "task", path);
    // Stopping the person's own task: an exactly empty body, so no reason is ever passed on.
    return workAction(request, search, "task.stop", `${path}/stop`, (raw) => (isTaskStopBody(raw) ? {} : null));
  }
  if (group === "teams") {
    if (parts.length === 3) return workRead(method, search, TEAMS_QUERY, "teams", `${base}/teams`);
    if (sub !== "tasks" || parts.length > 7) return undefined;
    if (parts.length === 7 && action !== "approve" && action !== "reject") return undefined;
    const team = segment(id, isWorkUuid);
    if (team === null) return badRequest();
    const path = `${base}/teams/${encodeURIComponent(team)}/tasks`;
    if (parts.length === 5) return workRead(method, search, TEAM_TASKS_QUERY, "team.tasks", path);
    const task = segment(subId, isWorkUuid);
    if (task === null) return badRequest();
    const taskPath = `${path}/${encodeURIComponent(task)}`;
    if (action !== "approve" && action !== "reject") return workRead(method, search, {}, "team.task", taskPath);
    return workAction(request, search, `team.task.${action}`, `${taskPath}/${action}`, (raw) => teamReviewBody(action, raw));
  }
  // Interaction cases: approval and consultation reads only (a takeover is answered in the
  // console), and a decision rebuilt as `{decision, expected_action_hash, response?}` under the
  // person's one UUID key, the only header passed on.
  if (group === "interactions") {
    if (parts.length === 3) {
      if (method !== "GET") return wrongMethod();
      const q = interactionsQuery(search.entries());
      if (q === null) return badRequest();
      return { name: "interactions", method: "GET", upstreamPath: `${base}/interactions${q}`, stream: false };
    }
    if (parts.length > 5) return undefined;
    const kase = segment(id, isInteractionCaseId);
    if (kase === null) return badRequest();
    const path = `${base}/interactions/${encodeURIComponent(kase)}`;
    if (parts.length === 4) return workRead(method, search, {}, "interaction", path);
    if (sub !== "resolve") return undefined;
    if (method !== "POST") return wrongMethod();
    if ([...search.keys()].length) return badRequest();
    const key = request.headers.get("idempotency-key");
    if (key === null || !DECISION_KEY.test(key)) return badRequest();
    const raw = await readBody(request, DECISION_BODY_MAX);
    if (raw instanceof Response) return raw;
    const body = interactionResolveBody(raw);
    if (!body) return badRequest();
    return {
      name: "interaction.resolve",
      method: "POST",
      upstreamPath: `${path}/resolve`,
      body: { ...body },
      idempotencyKey: key,
      stream: false,
    };
  }
  if (group === "runs" && parts.length === 5 && sub === "timeline") {
    const run = segment(id, isRunId);
    if (run === null) return badRequest();
    return workRead(method, search, TIMELINE_QUERY, "run.timeline", `${base}/runs/${encodeURIComponent(run)}/timeline`);
  }
  return undefined;
}
