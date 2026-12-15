/**
 * The workspace search body (`POST /api/client/v1/workspaces/{id}/search`), under the one rule
 * every host applies: the web Worker and the clients here, the desktop host in Rust
 * (`workspace_search_body`). This module has no imports, so the Worker can check a body with the
 * same rule without bundling the rest of the core package.
 *
 * The upstream takes `{q, scopes?, limit?, cursor?}` and nothing else:
 * - `q`, a string normalized to NFC, trimmed (ECMAScript `trim`), then 2 to 200 code points;
 * - `scopes`, a non-empty list of `knowledge`, `tasks`, `team_tasks` and `agents`, each once
 *   (absent: all four);
 * - `limit`, a whole number from 1 to 50 (absent: the server's default);
 * - `cursor`, a section's `next_cursor`: a non-empty string of at most 512 UTF-16 units, with
 *   exactly one scope and the same `q`.
 * An explicit `null` is never "absent" there and is refused. The request body is at most 8 KiB.
 * On top of that, a query holding a lone surrogate is refused, because it has no UTF-8 form and
 * the desktop host cannot carry it.
 */

/** The upstream's shortest search query, in code points once normalized and trimmed. */
export const SEARCH_QUERY_MIN = 2;
/** The upstream's longest search query, in code points once normalized and trimmed. */
export const SEARCH_QUERY_MAX = 200;
/** The upstream's most results per section and request. */
export const SEARCH_LIMIT_MAX = 50;
/** The upstream's longest cursor, in UTF-16 units (`String.length`). */
export const SEARCH_CURSOR_MAX = 512;
/** The upstream's largest search request body, in bytes. */
export const SEARCH_BODY_MAX = 8 * 1024;

/** The searchable sections, in the fixed order the upstream answers them. */
export const SEARCH_SCOPES = ["knowledge", "tasks", "team_tasks", "agents"] as const;
export type SearchScope = (typeof SEARCH_SCOPES)[number];

/** The sign-in scope the search route needs. */
export const SEARCH_SIGN_IN_SCOPE = "search";

/** A search body as it is forwarded: `q` normalized and trimmed, the rest only when given. */
export interface WorkspaceSearchBody {
  q: string;
  scopes?: SearchScope[];
  limit?: number;
  cursor?: string;
}

const KEYS = new Set(["q", "scopes", "limit", "cursor"]);
const LONE_SURROGATE = /\p{Cs}/u;

/**
 * The search query as the upstream reads it (NFC, then ECMAScript `trim`), or null when it is not
 * a string, holds a lone surrogate or is outside 2 to 200 code points.
 */
export function searchQuery(raw: unknown): string | null {
  if (typeof raw !== "string" || LONE_SURROGATE.test(raw)) return null;
  const q = raw.normalize("NFC").trim();
  const n = Array.from(q).length;
  return n >= SEARCH_QUERY_MIN && n <= SEARCH_QUERY_MAX ? q : null;
}

/**
 * The search body to forward, or null when `input` is not one the upstream takes. `input` is the
 * decoded JSON body: a plain object with `q` and, optionally, `scopes`, `limit` and `cursor`; any
 * other key, a wrong type, an out-of-range value or an explicit `null` refuses it. `scopes` comes
 * back in the fixed section order. The size of the body as sent is checked by each host where it
 * reads the bytes (`workspaceSearchBodySize`).
 */
export function workspaceSearchBody(input: unknown): WorkspaceSearchBody | null {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return null;
  const body = input as Record<string, unknown>;
  for (const key of Object.keys(body)) if (!KEYS.has(key)) return null;
  const q = searchQuery(body.q);
  if (q === null) return null;
  const out: WorkspaceSearchBody = { q };
  if (Object.hasOwn(body, "scopes")) {
    const scopes = body.scopes;
    if (!Array.isArray(scopes) || scopes.length === 0) return null;
    const seen = new Set<string>();
    for (const s of scopes) {
      if (typeof s !== "string" || !(SEARCH_SCOPES as readonly string[]).includes(s) || seen.has(s)) return null;
      seen.add(s);
    }
    out.scopes = SEARCH_SCOPES.filter((s) => seen.has(s));
  }
  if (Object.hasOwn(body, "limit")) {
    const limit = body.limit;
    if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > SEARCH_LIMIT_MAX) return null;
    out.limit = limit;
  }
  if (Object.hasOwn(body, "cursor")) {
    const cursor = body.cursor;
    if (typeof cursor !== "string" || cursor.length === 0 || cursor.length > SEARCH_CURSOR_MAX) return null;
    if (out.scopes?.length !== 1) return null;
    out.cursor = cursor;
  }
  return out;
}

/**
 * The size in bytes of a body as `JSON.stringify` writes it, which is what a client sends and what
 * the desktop host measures (`serde_json` writes the same bytes for strings without a lone
 * surrogate and whole numbers).
 */
export function workspaceSearchBodySize(body: Record<string, unknown>): number {
  return new TextEncoder().encode(JSON.stringify(body)).byteLength;
}

/**
 * Whether a server check (`GET /api/client/v1/meta`) names workspace search among what it
 * `supports`, served or not: a server that knows the route knows its `search` sign-in scope. A
 * server that does not know a scope refuses the whole sign-in naming it, so the hosts ask for
 * `search` only when this holds. Its value only says whether the route is switched on, and a known
 * scope whose route is off is left out of the grant without an error, so the key decides, not its
 * value.
 */
export function serverKnowsSearchScope(meta: unknown): boolean {
  if (typeof meta !== "object" || meta === null) return false;
  const supports = (meta as Record<string, unknown>).supports;
  if (typeof supports !== "object" || supports === null || Array.isArray(supports)) return false;
  return typeof (supports as Record<string, unknown>).workspace_search === "boolean";
}
