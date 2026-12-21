/**
 * The Knowledge Base search body (`POST /api/client/v1/workspaces/{id}/knowledge/search`), under
 * the one rule every host applies: the web Worker and the clients here, the desktop host in Rust
 * (`knowledge_search_body`). This module has no imports, so the Worker can check a body with the
 * same rule without bundling the rest of the core package.
 *
 * The upstream takes `{query, limit?}` and nothing else: `query` a string that is not empty once
 * trimmed (ECMAScript `trim`) and at most 500 code points after trimming, `limit` a whole number
 * from 1 to 50 when given (an explicit `null` is not "absent" there and is refused). Its request
 * body is at most 8 KiB. On top of that, a query holding a lone surrogate is refused, because it
 * has no UTF-8 form and the desktop host cannot carry it.
 */

/** The upstream's longest search query, in code points once trimmed (`maxWorkspaceVaultSearchQueryChars`). */
export const KNOWLEDGE_SEARCH_QUERY_MAX = 500;
/** The upstream's most search results per request (`maxWorkspaceVaultSearchResults`). */
export const KNOWLEDGE_SEARCH_LIMIT_MAX = 50;
/** The upstream's largest search request body, in bytes. */
export const KNOWLEDGE_SEARCH_BODY_MAX = 8 * 1024;

/** A search body as it is forwarded: the query trimmed, and `limit` only when it was given. */
export interface KnowledgeSearchBody {
  query: string;
  limit?: number;
}

const LONE_SURROGATE = /\p{Cs}/u;

/**
 * The search body to forward, or null when `input` is not one the upstream takes. `input` is the
 * decoded JSON body: a plain object with `query` and, optionally, `limit`; any other key, a wrong
 * type, an out-of-range value or an explicit `null` refuses it. The size of the body as sent is
 * checked by each host where it reads the bytes (`knowledgeSearchBodySize`).
 */
export function knowledgeSearchBody(input: unknown): KnowledgeSearchBody | null {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return null;
  const body = input as Record<string, unknown>;
  for (const key of Object.keys(body)) if (key !== "query" && key !== "limit") return null;
  const raw = body.query;
  if (typeof raw !== "string" || LONE_SURROGATE.test(raw)) return null;
  const query = raw.trim();
  if (!query || Array.from(query).length > KNOWLEDGE_SEARCH_QUERY_MAX) return null;
  if (!Object.hasOwn(body, "limit")) return { query };
  const limit = body.limit;
  if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > KNOWLEDGE_SEARCH_LIMIT_MAX) return null;
  return { query, limit };
}

/**
 * The size in bytes of `{query, limit?}` as `JSON.stringify` writes it, which is what a client
 * sends and what the desktop host measures (`serde_json` writes the same bytes for a string
 * without a lone surrogate and a whole number).
 */
export function knowledgeSearchBodySize(query: string, limit?: number): number {
  return new TextEncoder().encode(JSON.stringify(limit === undefined ? { query } : { query, limit })).byteLength;
}
