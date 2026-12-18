import {
  mapWorkspaceSearch,
  RpcError,
  type SearchHit,
  type SearchScope,
  type SearchSection,
  searchQuery,
  workspaceSearchOf,
} from "@dewee/core";
import { type Query, useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useRef, useState } from "react";
import { useRuntime } from "../../runtime";
import { recheckWhileHeld, useWithdrawal, withdraws } from "../../shared/held-read";
import { UnreadableReplyError } from "../../shared/read-failure";
import { readRequest } from "../../shared/read-retry";
import { useSession } from "../../shell/session";

/**
 * The workspace search's reads (`search.query`). Matching, ranking and highlighting are the
 * server's: it ignores Vietnamese diacritics and case and marks what matched, so this client never
 * matches server results itself. Every section keeps the rule of the screen it comes from, applied
 * by the server; nothing here grants access.
 */

/** How long typing pauses before a search is sent: each search spends the person's search budget. */
export const SEARCH_DEBOUNCE_MS = 350;

export class UnreadableSearchError extends UnreadableReplyError {
  constructor() {
    super("The search answer could not be read.");
  }
}

/** The answer of one search: its sections, in the server's order. */
export interface SearchAnswer {
  sections: SearchSection[];
}

function parseAnswer(raw: unknown): SearchAnswer {
  const mapped = mapWorkspaceSearch(raw);
  if (!mapped.sections) throw new UnreadableSearchError();
  return { sections: mapped.sections };
}

/**
 * The text to search for once typing pauses for `SEARCH_DEBOUNCE_MS`, normalized as the server
 * reads it, or null while it is shorter than the server takes. Nothing new is taken while an
 * input method is composing (Vietnamese Telex, for example), so a half-composed word is never sent.
 */
export function useSearchText(typed: string, composing: boolean): string | null {
  const wanted = searchQuery(typed);
  const [settled, setSettled] = useState(wanted);
  useEffect(() => {
    if (composing) return;
    if (wanted === null) {
      setSettled(null);
      return;
    }
    const timer = setTimeout(() => setSettled(wanted), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [wanted, composing]);
  // A query that became too short stops at once; a longer one waits for typing to pause.
  return wanted === null ? null : settled;
}

/** Whether the page becoming visible reads a search again: only while results are on screen. */
function refocusWhileHeld(query: Query<SearchAnswer>): boolean {
  if (query.state.data === undefined) return false;
  const error = query.state.error;
  const wait = error instanceof RpcError ? (error.retryAfterMs ?? 0) : 0;
  return Date.now() >= query.state.errorUpdatedAt + wait;
}

/** What a section shows beyond the first answer: a Try again's answer, further pages, their state. */
interface SectionExtra {
  /** The answer of a Try again of this section alone, in place of the first answer's. */
  replaced?: SearchSection;
  /** Results of further pages, in order. */
  more: SearchHit[];
  /** The cursor for the next page once a further page was read; null: no further page. */
  cursor?: string | null;
  busy?: boolean;
  /** The failure of the last Show more or Try again of this section. */
  error?: unknown;
}

/** One section as the screen shows it. */
export interface ShownSection extends SearchSection {
  /** Results that could not be read, counted so a section of only those is not "nothing found". */
  unreadable: number;
  hits: SearchHit[];
  busy: boolean;
  error?: unknown;
  /** Reads the next page of this section alone; undefined when there is none. */
  loadMore?: () => void;
  /** Asks this section alone again, from its first page. */
  retry: () => void;
}

/**
 * The search for `q` (already normalized and within the server's bounds) across `scopes`, in the
 * open workspace and for the signed-in person. The key carries the person, the workspace, the text
 * and the sections, so a switch of any of them never shows the earlier answer, and a newer search
 * cancels the older request through its signal; its late answer is never shown.
 *
 * Results obey revocation while they are on screen: read again every minute and when the page
 * becomes visible again, not kept once left (`gcTime: 0`), and removed from memory by a failure
 * that withdraws them. A search is a POST each of which spends the person's search budget, so a
 * failed one is never sent again automatically: no retry, no read when the browser comes back
 * online, and no timed read once nothing is held; a person's Try again sends exactly one.
 *
 * Show more reads one section at a time with that section's cursor and the same `q`, as the server
 * requires. A Try again of a section asks that section alone. Both are dropped when the search, the
 * workspace or the person changes, and when a recheck no longer answers that section.
 */
export function useWorkspaceSearch(q: string | null, scopes: readonly SearchScope[]) {
  const { transport } = useRuntime();
  const principal = useSession((s) => s.user?.id ?? "none");
  const ws = useSession((s) => s.workspace?.id ?? "none");
  const enabled = q !== null && scopes.length > 0;
  const queryKey = [principal, ws, "search.query", q, scopes.join(",")];
  const query = useQuery<SearchAnswer>({
    queryKey,
    enabled,
    gcTime: 0,
    retry: false,
    refetchInterval: recheckWhileHeld,
    refetchOnWindowFocus: refocusWhileHeld,
    refetchOnReconnect: false,
    networkMode: "always",
    queryFn: async (ctx) => parseAnswer(await transport.request("search.query", { q, scopes: [...scopes] }, readRequest(ctx))),
  });
  const failure = useWithdrawal(query, queryKey);
  const withdrawn = query.isError && withdraws(failure);
  const data = withdrawn ? undefined : query.data;

  const [extras, setExtras] = useState<Partial<Record<SearchScope, SectionExtra>>>({});
  const keyText = JSON.stringify(queryKey);
  const controllers = useRef(new Set<AbortController>());
  // A new search, workspace or person: earlier pages and Try again answers belong to the old one.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `keyText` is the trigger.
  useEffect(() => {
    setExtras({});
    for (const c of controllers.current) c.abort();
    controllers.current.clear();
  }, [keyText]);
  useEffect(() => {
    const live = controllers.current;
    return () => {
      for (const c of live) c.abort();
    };
  }, []);
  // A recheck answered: a section it no longer answers with results drops what was added to it,
  // and every section shows the recheck's own answer.
  const answeredAt = query.dataUpdatedAt;
  // biome-ignore lint/correctness/useExhaustiveDependencies: `answeredAt` is the trigger.
  useEffect(() => {
    setExtras((current) => {
      const next: Partial<Record<SearchScope, SectionExtra>> = {};
      for (const s of query.data?.sections ?? []) {
        const kept = current[s.scope];
        if (kept && (s.status === "ok" || s.status === "partial") && !kept.replaced) next[s.scope] = kept;
      }
      return next;
    });
  }, [answeredAt]);

  const keyNow = useRef(keyText);
  keyNow.current = keyText;
  const ask = useCallback(
    async (scope: SearchScope, cursor: string | undefined) => {
      if (q === null) return;
      const asked = keyNow.current;
      const controller = new AbortController();
      controllers.current.add(controller);
      setExtras((e) => ({ ...e, [scope]: { more: [], ...e[scope], busy: true, error: undefined } }));
      try {
        const body = workspaceSearchOf({ q, scopes: [scope], ...(cursor ? { cursor } : {}) });
        const answer = parseAnswer(await transport.request("search.query", body, { signal: controller.signal }));
        if (keyNow.current !== asked) return;
        const section = answer.sections.find((s) => s.scope === scope);
        setExtras((e) => {
          const was = e[scope] ?? { more: [] };
          if (!section) return { ...e, [scope]: { ...was, busy: false, error: new UnreadableSearchError() } };
          if (!cursor) return { ...e, [scope]: { replaced: section, more: [], busy: false } };
          const hits = section.results.filter((h): h is SearchHit => h !== null);
          return { ...e, [scope]: { ...was, more: [...was.more, ...hits], cursor: section.nextCursor ?? null, busy: false } };
        });
      } catch (error) {
        if (controller.signal.aborted || keyNow.current !== asked) return;
        // A cursor the server no longer takes ends paging for this section; anything else is shown.
        const badCursor = cursor && error instanceof RpcError && error.code === "INVALID_REQUEST";
        setExtras((e) => ({
          ...e,
          [scope]: { more: [], ...e[scope], busy: false, ...(badCursor ? { cursor: null } : { error }) },
        }));
      } finally {
        controllers.current.delete(controller);
      }
    },
    [q, transport],
  );

  const sections: ShownSection[] = (data?.sections ?? []).map((first) => {
    const extra = extras[first.scope];
    const base = extra?.replaced ?? first;
    const hits = base.results.filter((h): h is SearchHit => h !== null);
    const cursor = extra?.cursor !== undefined ? extra.cursor : base.nextCursor;
    const shownHits = [...hits, ...(extra?.more ?? [])];
    const seen = new Set<string>();
    return {
      ...base,
      // Each result once, where it was first listed: a further page may repeat one as results move.
      hits: shownHits.filter((h) => {
        const key = `${h.kind}:${h.id}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      }),
      unreadable: base.results.length - hits.length,
      busy: extra?.busy === true,
      error: extra?.error,
      loadMore: cursor && (base.status === "ok" || base.status === "partial") ? () => void ask(base.scope, cursor) : undefined,
      retry: () => void ask(base.scope, undefined),
    };
  });

  return { ...query, queryKey, enabled, failure, withdrawn, sections: data ? sections : undefined };
}
