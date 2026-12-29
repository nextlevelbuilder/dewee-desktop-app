/**
 * Adding a text document to the Knowledge Base
 * (`POST /api/client/v1/workspaces/{id}/knowledge/documents`), under the one rule every host
 * applies: the web Worker and the clients here, the desktop host in Rust (`auth/knowledge_add.rs`).
 * This module's only import has none itself, so the Worker can apply the rule without bundling the
 * rest of the core package.
 *
 * Served upstream behind the `knowledge` and `knowledge_write` scopes, `chat.use` and the knowledge
 * flag. `personal` belongs to the chosen agent; `shared` is for every agent and takes an owner or
 * admin. The server chooses the path, so nothing is ever overwritten. It takes an
 * `Idempotency-Key`: the same key and body answer the first result.
 */
import { isAgentRef } from "./agent-change-routes";

/** The sign-in scope the write needs, beside `knowledge`. */
export const KNOWLEDGE_WRITE_SCOPE = "knowledge_write";
/** The server's longest title and content, in characters. */
export const KNOWLEDGE_TITLE_MAX = 200;
export const KNOWLEDGE_CONTENT_MAX = 100_000;
/** The largest body read: the content at four bytes a character, with room for JSON escapes. */
export const KNOWLEDGE_ADD_BODY_MAX = 512 * 1024;

export type KnowledgeScope = "personal" | "shared";

export interface KnowledgeAddBody {
  agent_id: string;
  title: string;
  content: string;
  scope: KnowledgeScope;
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are exactly what this refuses
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
const LONE_SURROGATE = /\p{Cs}/u;

const text = (v: unknown, max: number): v is string =>
  typeof v === "string" && v.trim() !== "" && Array.from(v).length <= max && !CONTROL.test(v) && !LONE_SURROGATE.test(v);

const FIELDS = ["agent_id", "title", "content", "scope"];

/** The body built again from exactly the four fields, or null. */
export function knowledgeAddBody(raw: unknown): KnowledgeAddBody | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const body = raw as Record<string, unknown>;
  if (Object.keys(body).some((key) => !FIELDS.includes(key))) return null;
  const { agent_id, title, content, scope } = body;
  if (!isAgentRef(agent_id) || !text(title, KNOWLEDGE_TITLE_MAX) || !text(content, KNOWLEDGE_CONTENT_MAX)) return null;
  if (scope !== "personal" && scope !== "shared") return null;
  return { agent_id, title, content, scope };
}

/**
 * Whether a server check (`GET /api/client/v1/meta`) says a sign-in may ask for `knowledge_write`.
 * A server that does not know a scope refuses the whole sign-in naming it.
 */
export function serverKnowsKnowledgeWriteScope(meta: unknown): boolean {
  return (meta as { supports?: { knowledge_write?: unknown } } | null | undefined)?.supports?.knowledge_write === true;
}
