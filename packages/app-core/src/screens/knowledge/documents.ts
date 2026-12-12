import { KNOWLEDGE_DOCUMENT_ID, KNOWLEDGE_FILTERS, KNOWLEDGE_SEARCH_QUERY_MAX, type KnowledgeFilter } from "@dewee/core";
import { isRec, PayloadShapeError, readEntries, requireList, str } from "../../features/agents/payload";

/**
 * The Knowledge Base documents a server reads for this person (`knowledge.documents.list` and
 * `knowledge.documents.get`). The server applies the document read rule: a document this person
 * cannot open never reaches a list or a detail, and is answered `not_found` exactly like a missing
 * one. Its text comes with secret-like spans already masked. Nothing here is cached beyond the
 * screen's own reads.
 */

/** Who a document is for: everyone in the workspace, a team, or one agent. Any other value reads as `other`. */
export type DocumentScope = KnowledgeFilter | "other";

export interface KnowledgeDocument {
  id: string;
  /** Undefined when the server sent none; the screen then shows a placeholder, never the id. */
  title?: string;
  /** Where the document came from in the vault (its path), when sent. */
  path?: string;
  docType?: string;
  scope: DocumentScope;
  summary?: string;
  createdAt?: string;
  updatedAt?: string;
  /**
   * The detail's text. Undefined: the server did not send any (a list row); an empty string: the
   * document is empty. The two are shown differently.
   */
  content?: string;
}

export interface DocumentPage {
  documents: KnowledgeDocument[];
  /** The next page's position; undefined on the last page. */
  nextCursor?: string;
}

/** The screen's filters: every document, or one `filter` the server takes. */
export type DocumentFilter = "all" | KnowledgeFilter;

export const DOCUMENT_FILTERS: readonly DocumentFilter[] = ["all", ...KNOWLEDGE_FILTERS];

/** Reads `?filter=`; anything unknown falls back to every document. */
export function parseDocumentFilter(value: string | null): DocumentFilter {
  return DOCUMENT_FILTERS.find((f) => f === value) ?? "all";
}

/** A document id the screen may ask for (a UUID), or undefined. */
export function documentIdOf(value: string | undefined): string | undefined {
  return value && KNOWLEDGE_DOCUMENT_ID.test(value) ? value : undefined;
}

function toScope(v: string | undefined): DocumentScope {
  return KNOWLEDGE_FILTERS.find((f) => f === v) ?? "other";
}

/** One document, or undefined when it has no id this client could ask for again. */
function toDocument(raw: unknown): KnowledgeDocument | undefined {
  if (!isRec(raw)) return undefined;
  const id = documentIdOf(typeof raw.id === "string" ? raw.id : undefined);
  if (!id) return undefined;
  const doc: KnowledgeDocument = { id, scope: toScope(str(raw, "scope")) };
  const title = str(raw, "title");
  if (title) doc.title = title;
  const path = str(raw, "path");
  if (path) doc.path = path;
  const docType = str(raw, "docType");
  if (docType) doc.docType = docType;
  const summary = str(raw, "summary");
  if (summary) doc.summary = summary;
  const createdAt = str(raw, "createdAt");
  if (createdAt) doc.createdAt = createdAt;
  const updatedAt = str(raw, "updatedAt");
  if (updatedAt) doc.updatedAt = updatedAt;
  // Not trimmed and kept when empty: an empty document is a real answer.
  if (typeof raw.content === "string") doc.content = raw.content;
  return doc;
}

/**
 * One page of documents. A missing list is unreadable, an empty list is "no documents", and
 * rows without a usable id are dropped (a non-empty page with none usable is unreadable).
 */
export function parseDocumentPage(raw: unknown): DocumentPage {
  const items = requireList("knowledge.documents.list", raw, "documents");
  const documents = readEntries("knowledge.documents.list", items, toDocument);
  const next = isRec(raw) ? str(raw, "nextCursor") : undefined;
  return next ? { documents, nextCursor: next } : { documents };
}

/** One document with its text; an answer without a usable document is unreadable. */
export function parseDocumentDetail(raw: unknown): KnowledgeDocument {
  const doc = isRec(raw) ? toDocument(raw.document) : undefined;
  if (!doc) throw new PayloadShapeError("knowledge.documents.get");
  return doc;
}

/**
 * The search a `?q=` value asks for: the text trimmed as every host trims it (ECMAScript `trim`).
 * Empty means no search, and the plain list is shown.
 */
export function searchTextOf(value: string | null): string {
  return (value ?? "").trim();
}

/** A search longer than the server takes (counted in code points once trimmed): it is not sent. */
export function searchTooLong(text: string): boolean {
  return Array.from(text).length > KNOWLEDGE_SEARCH_QUERY_MAX;
}

/**
 * The documents a search found, best match first, each once (where it ranks highest). A missing
 * result list is unreadable, an empty one is "no match", and a hit without a usable document is
 * dropped (a non-empty answer with none usable is unreadable). The server's score is not shown.
 *
 * `capped` says the server sent as many hits as were asked for (`limit`), counted before repeats
 * and unusable hits are dropped, so the answer may leave matches out even when fewer show.
 */
export function parseSearchResults(raw: unknown, limit: number): SearchFound {
  const items = requireList("knowledge.documents.search", raw, "results");
  const hits = readEntries("knowledge.documents.search", items, (item) => (isRec(item) ? toDocument(item.document) : undefined));
  const seen = new Set<string>();
  const out: KnowledgeDocument[] = [];
  for (const d of hits) {
    if (seen.has(d.id)) continue;
    seen.add(d.id);
    out.push(d);
  }
  return { documents: out, capped: items.length >= limit };
}

/** What a search found: the documents to show, and whether the server's answer was cut at the limit. */
export interface SearchFound {
  documents: KnowledgeDocument[];
  capped: boolean;
}

/** A server time as a date, or undefined when it is not one. */
export function documentTime(value: string | undefined): Date | undefined {
  if (!value) return undefined;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? undefined : d;
}
