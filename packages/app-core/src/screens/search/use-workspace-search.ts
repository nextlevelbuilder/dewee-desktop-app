import {
  type ConnectionState,
  mapWorkspaceSearch,
  RpcError,
  SEARCH_LIMIT_MAX,
  type SearchHit,
  type SearchScope,
  type SearchSection,
  searchQuery,
  workspaceSearchOf,
} from "@dewee/core";
import { type Query, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRuntime } from "../../runtime";
import { recheckWhileHeld, useWithdrawal, withdraws } from "../../shared/held-read";
import { readFailure, UnreadableReplyError } from "../../shared/read-failure";
import { readRequest, refetchPressed } from "../../shared/read-retry";
import { useSession } from "../../shell/session";

/**
 * The workspace search's reads (`search.query`). Matching, ranking and highlighting are the
 * server's: it ignores Vietnamese diacritics and case and marks what matched, so this client never
 * matches server results itself. Every section keeps the rule of the screen it comes from, applied
 * by the server; nothing here grants access.
 */

/** How long typing pauses before a search is sent: each search spends the person's search budget. */
export const SEARCH_DEBOUNCE_MS = 350;

/**
 * The most further reads one recheck spends on one section, each of up to `SEARCH_LIMIT_MAX`
 * results, to list again what Show more added. The server allows 120 searches a minute, 20 at once.
 */
export const RECHECK_FURTHER_READS = 4;

export class UnreadableSearchError extends UnreadableReplyError {
  constructor() {
    super("The search answer could not be read.");
  }
}

/** One section as a search answered it, with what Show more had added read again. */
interface AnsweredSection extends SearchSection {
  /** Why what Show more had added could not be read again; what it added is then not listed. */
  moreError?: unknown;
  /** Results this search listed earlier and this answer does not, by `hitKey`. */
  gone: string[];
}

/** The answer of one search: its sections, in the server's order. */
export interface SearchAnswer {
  sections: AnsweredSection[];
  /** When this answer was asked for, on the hook's own count: anything older is not shown beside it. */
  began: number;
}

function parseSections(raw: unknown): SearchSection[] {
  const mapped = mapWorkspaceSearch(raw);
  if (!mapped.sections) throw new UnreadableSearchError();
  return mapped.sections;
}

const hitKey = (h: SearchHit) => `${h.kind}:${h.id}`;
const isHit = (h: SearchHit | null): h is SearchHit => h !== null;
/** Whether a section came with results, all or some of them. */
const answered = (s: Pick<SearchSection, "status">) => s.status === "ok" || s.status === "partial";
/** Whether a section is listed whole: nothing is behind Show more, unread or unreadable. */
const isWhole = (s: AnsweredSection) => s.status === "ok" && !s.nextCursor && s.moreError === undefined && s.results.every(isHit);

/**
 * The one section a request for `scope` alone answered. A section that timed out or failed inside
 * a good answer is a failure too; one that is refused or off is an answer.
 */
function onlySection(raw: unknown, scope: SearchScope): SearchSection {
  const section = parseSections(raw).find((s) => s.scope === scope);
  if (!section) throw new UnreadableSearchError();
  return section;
}

/** A rejected cursor or an unreadable page says nothing about access to the rest of the search. */
function refusesSearch(error: unknown, connection: ConnectionState): boolean {
  const failure = readFailure(error, connection);
  return failure.kind !== "invalid" && failure.kind !== "unreadable" && withdraws(failure);
}

/** `section` with its next page; a page that says the section is refused or off replaces it. */
function withPage(section: SearchSection, page: SearchSection): SearchSection {
  if (!answered(page)) return page;
  const status = page.status === "partial" ? "partial" : section.status;
  return { ...section, status, results: [...section.results, ...page.results], nextCursor: page.nextCursor };
}

/** Thrown when a section's next page timed out or failed inside a good answer. */
class PageFailedError extends Error {
  constructor() {
    super("The next results could not be read.");
  }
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

/** One further page of a section, and when it arrived. */
interface FurtherPage {
  at: number;
  section: SearchSection;
}

/** What a person's Show more or Try again added to one section since the search was last read. */
interface SectionExtra {
  /** The answer of a Try again of this section alone, in place of the search's own. */
  replaced?: { at: number; section: SearchSection };
  /** Further pages, in order. */
  pages: FurtherPage[];
  busy?: boolean;
  /** How the last Show more or Try again ended, and when. `done`: the server took no further cursor. */
  last?: { at: number; error?: unknown; done?: boolean };
}

type Extras = Partial<Record<SearchScope, SectionExtra>>;

/** One section as the screen shows it. */
export interface ShownSection extends SearchSection {
  /** Results that could not be read, counted so a section of only those is not "nothing found". */
  unreadable: number;
  hits: SearchHit[];
  busy: boolean;
  error?: unknown;
  /**
   * Results listed earlier are missing from a section listed whole, so none of them only moved
   * behind Show more. The server does not say why: changed, removed, or no longer allowed.
   */
  removed: boolean;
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
 * failed one is not sent again automatically: no retry and no timed read once nothing is held; a
 * person's Try again sends exactly one. The one exception is a search nobody answered (no
 * connection, or no answer in time) with no results held: when the browser comes back online it is
 * sent once more, and not again until the person searches or tries again. A refusal, a rate limit
 * or a failing server is never asked again this way.
 *
 * Show more reads one section at a time with that section's cursor and the same `q`, as the server
 * requires. A Try again of a section asks that section alone. A recheck starts from the first page
 * and then lists each section again as far as the person had it, following the fresh cursor, before
 * anything on screen changes: nothing stays listed that the server did not return again, and the
 * list keeps its length. That costs one request for each `SEARCH_LIMIT_MAX` added results, at most
 * `RECHECK_FURTHER_READS` a section; what is beyond that, or could not be read, goes back behind
 * Show more. All of it is dropped when the search, the workspace or the person changes.
 */
export function useWorkspaceSearch(q: string | null, scopes: readonly SearchScope[]) {
  const { transport } = useRuntime();
  const queryClient = useQueryClient();
  const principal = useSession((s) => s.user?.id ?? "none");
  const ws = useSession((s) => s.workspace?.id ?? "none");
  const enabled = q !== null && scopes.length > 0;
  const scopeKey = scopes.join(",");
  const queryKey = useMemo(() => [principal, ws, "search.query", q, scopeKey], [principal, ws, q, scopeKey]);
  const keyText = JSON.stringify(queryKey);
  /** Counts requests started and answers taken, so an older one is told from a newer one. */
  const moment = useRef(0);
  /** How many results of each section the person has listed with Show more or Try again. */
  const depth = useRef<{ key: string; by: Partial<Record<SearchScope, number>> }>({ key: keyText, by: {} });
  // Dropped here, not in an effect: the first read of a search must not list again what an earlier visit to it added.
  if (depth.current.key !== keyText) depth.current = { key: keyText, by: {} };
  /** The results on screen, by section. */
  const listed = useRef<{ key: string; by: Partial<Record<SearchScope, string[]>> }>({ key: keyText, by: {} });
  const query = useQuery<SearchAnswer>({
    queryKey,
    enabled,
    gcTime: 0,
    retry: false,
    refetchInterval: recheckWhileHeld,
    refetchOnWindowFocus: refocusWhileHeld,
    refetchOnReconnect: false,
    networkMode: "always",
    queryFn: async (ctx) => {
      const began = ++moment.current;
      const first = parseSections(await transport.request("search.query", { q, scopes: [...scopes] }, readRequest(ctx)));
      /** Lists a section again as far as the person had it. */
      const again = async (start: SearchSection): Promise<Omit<AnsweredSection, "gone">> => {
        let section = start;
        for (let reads = 0; reads < RECHECK_FURTHER_READS && answered(section) && section.nextCursor; reads++) {
          // Read each time: a Show more may land meanwhile.
          const wanted = depth.current.key === keyText ? (depth.current.by[section.scope] ?? 0) : 0;
          const missing = wanted - section.results.length;
          if (missing <= 0) break;
          try {
            const limit = Math.min(SEARCH_LIMIT_MAX, missing);
            const body = workspaceSearchOf({ q, scopes: [section.scope], limit, cursor: section.nextCursor });
            const page = onlySection(await transport.request("search.query", body, { signal: ctx.signal }), section.scope);
            if (page.status === "timeout" || page.status === "error") throw new PageFailedError();
            section = withPage(section, page);
          } catch (moreError) {
            if (ctx.signal.aborted || refusesSearch(moreError, transport.state())) throw moreError;
            return { ...section, moreError };
          }
        }
        return section;
      };
      const sections = await Promise.all(first.map(again));
      const before = listed.current.key === keyText ? listed.current.by : {};
      return {
        began,
        sections: sections.map((s) => {
          const now = new Set(s.results.filter(isHit).map(hitKey));
          return { ...s, gone: (before[s.scope] ?? []).filter((key) => !now.has(key)) };
        }),
      };
    },
  });
  const failure = useWithdrawal(query, queryKey);
  const withdrawn = query.isError && withdraws(failure);
  const data = withdrawn ? undefined : query.data;

  const [extras, setExtras] = useState<Extras>({});
  const controllers = useRef(new Set<AbortController>());
  /** The search already sent again because the browser came back online. */
  const resent = useRef<string | null>(null);
  // A new search or a refusal discards every page and pending section request for the old answer.
  useEffect(() => {
    if (withdrawn) {
      depth.current = { key: keyText, by: {} };
      listed.current = { key: keyText, by: {} };
    }
    setExtras({});
    resent.current = null;
    for (const c of controllers.current) c.abort();
    controllers.current.clear();
  }, [keyText, withdrawn]);
  useEffect(() => {
    const live = controllers.current;
    return () => {
      for (const c of live) c.abort();
    };
  }, []);
  // A newer answer lists again what was added, so the older copies leave memory too.
  const began = data?.began;
  useEffect(() => {
    setExtras((current) => {
      const next: Extras = {};
      for (const [scope, extra] of Object.entries(current) as [SearchScope, SectionExtra][]) next[scope] = since(extra, began);
      return next;
    });
  }, [began]);

  // The hosts' connection state only says who is signed in, so the browser says when it is back.
  const { refetch } = query;
  const unanswered = enabled && query.isError && !query.isFetching && query.data === undefined && failure.noAnswer === true;
  useEffect(() => {
    if (!unanswered) return;
    const again = () => {
      if (resent.current === keyText) return;
      resent.current = keyText;
      void refetch();
    };
    window.addEventListener("online", again);
    return () => window.removeEventListener("online", again);
  }, [unanswered, keyText, refetch]);
  /** A person's Try again of the whole search: one request, and a lost connection may resend it once. */
  const tryAgain = () => {
    resent.current = null;
    void refetchPressed({ queryKey, refetch });
  };

  const keyNow = useRef(keyText);
  keyNow.current = keyText;
  /** Reads one section alone: its next page after `listedCount` results, or its first page again. */
  const ask = useCallback(
    async (scope: SearchScope, next?: { cursor: string; listedCount: number }) => {
      if (q === null) return;
      const asked = keyNow.current;
      const controller = new AbortController();
      controllers.current.add(controller);
      const settle = (change: (was: SectionExtra) => SectionExtra) =>
        setExtras((e) => ({ ...e, [scope]: change(e[scope] ?? { pages: [] }) }));
      const reach = (count: number) => {
        const by = depth.current.key === asked ? depth.current.by : {};
        depth.current = { key: asked, by: { ...by, [scope]: count } };
      };
      settle((was) => ({ ...was, busy: true }));
      try {
        const body = workspaceSearchOf({ q, scopes: [scope], ...(next ? { cursor: next.cursor } : {}) });
        const section = onlySection(await transport.request("search.query", body, { signal: controller.signal }), scope);
        if (controller.signal.aborted || keyNow.current !== asked) return;
        if (next && (section.status === "timeout" || section.status === "error")) throw new PageFailedError();
        const at = ++moment.current;
        if (!next || !answered(section)) {
          reach(section.results.length);
          settle(() => ({ replaced: { at, section }, pages: [], last: { at } }));
          return;
        }
        reach(next.listedCount + section.results.length);
        settle((was) => ({ ...was, pages: [...was.pages, { at, section }], busy: false, last: { at } }));
      } catch (error) {
        if (controller.signal.aborted || keyNow.current !== asked) return;
        if (refusesSearch(error, transport.state())) {
          // A request-level refusal covers the search, unlike a section marked forbidden in a
          // successful reply. Stop any older recheck before it can put those results back.
          const held = queryClient.getQueryCache().find<SearchAnswer, unknown>({ queryKey, exact: true });
          if (!held) return;
          await held.cancel({ silent: true });
          held.setState({
            data: undefined,
            dataUpdatedAt: 0,
            status: "error",
            fetchStatus: "idle",
            error,
            errorUpdatedAt: Date.now(),
            errorUpdateCount: held.state.errorUpdateCount + 1,
          });
          return;
        }
        const at = ++moment.current;
        // A cursor the server no longer takes ends paging for this section; anything else is shown.
        const badCursor = next && error instanceof RpcError && error.code === "INVALID_REQUEST";
        settle((was) => ({ ...was, busy: false, last: badCursor ? { at, done: true } : { at, error } }));
      } finally {
        controllers.current.delete(controller);
      }
    },
    [q, transport, queryClient, queryKey],
  );

  const sections = data?.sections.map((first): ShownSection => {
    const extra = since(extras[first.scope] ?? { pages: [] }, data.began);
    const own = extra.replaced?.section ?? first;
    const pages = answered(own) ? extra.pages : [];
    const base = pages.reduce((s, p) => withPage(s, p.section), own);
    // Each result once, where it was first listed: a further page may repeat one as results move.
    const hits = [...new Map(base.results.filter(isHit).map((h) => [hitKey(h), h])).values()];
    const { nextCursor: cursor } = base;
    const more = cursor && answered(base) && !extra.last?.done ? { cursor, listedCount: base.results.length } : undefined;
    const shown = new Set(hits.map(hitKey));
    return {
      ...base,
      hits,
      unreadable: base.results.filter((h) => !isHit(h)).length,
      busy: extra.busy === true,
      error: extra.busy ? undefined : extra.last ? extra.last.error : first.moreError,
      removed: isWhole(first) && own === first && first.gone.some((key) => !shown.has(key)),
      loadMore: more && (() => void ask(base.scope, more)),
      retry: () => void ask(base.scope),
    };
  });
  // What a recheck compares its answer with: the results on screen, and those already missing.
  useEffect(() => {
    const by: Partial<Record<SearchScope, string[]>> = {};
    for (const s of data?.sections ?? []) by[s.scope] = [...s.gone];
    for (const s of sections ?? []) by[s.scope] = [...new Set([...(by[s.scope] ?? []), ...s.hits.map(hitKey)])];
    listed.current = { key: keyText, by };
  });

  return { ...query, queryKey, enabled, failure, withdrawn, sections, tryAgain };
}

/** What of `extra` is newer than an answer asked for at `began`; a request still running stays. */
function since(extra: SectionExtra, began = Number.POSITIVE_INFINITY): SectionExtra {
  const { replaced, last } = extra;
  return {
    ...(replaced && replaced.at > began ? { replaced } : {}),
    pages: extra.pages.filter((p) => p.at > began),
    busy: extra.busy,
    ...(last && last.at > began ? { last } : {}),
  };
}
