// @vitest-environment jsdom
import { type RequestOptions, RpcError } from "@dewee/core";
import { focusManager, onlineManager } from "@tanstack/react-query";
import { act, cleanup, fireEvent, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Handlers, renderScreen } from "../../features/agents/screen-test-harness";
import KnowledgeScreen from ".";
import { KNOWLEDGE_RECHECK_MS, KNOWLEDGE_SEARCH_DEBOUNCE_MS } from "./use-documents";

const DOC = "6f1d2c3b-4a5e-4f60-8a7b-9c0d1e2f3a4b";
const OTHER = DOC.replace("6f", "7f");
const ROUTE = "/knowledge/:documentId?";
const RETURNS = { id: DOC, title: "Return policy", scope: "shared", summary: "Refunds within 30 days" };
const PRICES = { id: OTHER, title: "Price list", scope: "team" };
const LISTED = { id: DOC.replace("6f", "9f"), title: "Listed only", scope: "shared" };

const show = (handlers: Handlers, path = "/knowledge") => renderScreen(<KnowledgeScreen />, { handlers, path, route: ROUTE });
const methodCalls = (request: { mock: { calls: unknown[][] } }, method: string) => request.mock.calls.filter((c) => c[0] === method);
const searches = (request: { mock: { calls: unknown[][] } }) => methodCalls(request, "knowledge.documents.search").map((c) => c[1]);
const hits = (...documents: unknown[]) => ({ results: documents.map((document, i) => ({ document, score: 1 - i / 10 })) });
const box = () => screen.getByRole("searchbox", { name: "Search documents" }) as HTMLInputElement;
const type = (value: string) => fireEvent.change(box(), { target: { value } });

/** A refusal as a host hands it over: the web shape (`relayCode`) or the desktop shape (`relay_code`). */
const refuse =
  (code: string, relay: string, shape: "web" | "desktop" = "web") =>
  () => {
    throw new RpcError({
      code,
      message: relay,
      retryable: false,
      details: shape === "web" ? { relayCode: relay } : { relay_code: relay, status: 403 },
    });
  };

/** Hides the page and shows it again (what `visibilitychange` reports). */
function refocus() {
  act(() => {
    focusManager.setFocused(false);
    focusManager.setFocused(true);
  });
}

/** The browser reports the network lost and back again (what the `online` event reports). */
function reconnect() {
  act(() => {
    onlineManager.setOnline(false);
    onlineManager.setOnline(true);
  });
}

/** An answer the test releases later. */
function deferred<T>() {
  let resolve: (value: T) => void = () => {};
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe("Knowledge search", () => {
  const flush = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
  beforeEach(() => vi.useFakeTimers({ shouldAdvanceTime: true }));
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("reads a whitespace-only query in the address as no search", async () => {
    const { request } = show({ "knowledge.documents.list": () => ({ documents: [LISTED] }) }, "/knowledge?q=%20%E2%80%A8");
    await flush(50);
    expect(screen.getByRole("link", { name: "Listed only" })).toBeTruthy();
    expect(searches(request)).toEqual([]);
  });

  it("explains a search longer than the server takes and sends nothing", async () => {
    const { request } = show({ "knowledge.documents.search": () => hits(RETURNS) }, `/knowledge?q=${"%F0%9F%98%80".repeat(501)}`);
    await flush(50);
    expect(screen.getByText("This search is too long")).toBeTruthy();
    expect(screen.getByText("Search for at most 500 characters.")).toBeTruthy();
    expect(searches(request)).toEqual([]);
  });

  it("shows each document once, where it ranks highest", async () => {
    show(
      { "knowledge.documents.search": () => hits(RETURNS, PRICES, { ...RETURNS, title: "Return policy (old)" }) },
      "/knowledge?q=returns",
    );
    await flush(50);
    expect(screen.getAllByRole("row")).toHaveLength(3);
    expect(screen.queryByRole("link", { name: "Return policy (old)" })).toBeNull();
  });

  it("says when nothing matches, and calls an answer of only malformed hits unreadable", async () => {
    show({ "knowledge.documents.search": () => ({ results: [] }) }, "/knowledge?q=returns");
    await flush(50);
    expect(screen.getByText("No matching documents")).toBeTruthy();
    cleanup();
    show({ "knowledge.documents.search": () => ({ results: [null, null] }) }, "/knowledge?q=returns");
    await flush(50);
    expect(screen.queryByText("No matching documents")).toBeNull();
    expect(screen.queryByRole("table")).toBeNull();
    expect(screen.getByText(/answered in a format this version of Dewee can't read/)).toBeTruthy();
  });

  it("never sends a failed search again by itself; Try again sends exactly one", async () => {
    let fail = true;
    const { request } = show(
      {
        "knowledge.documents.search": () => {
          if (fail) throw new RpcError({ code: "UNAVAILABLE", message: "Down.", retryable: true });
          return hits(RETURNS);
        },
      },
      "/knowledge?q=returns",
    );
    await flush(30_000);
    expect(searches(request)).toHaveLength(1);
    // Nor when the page becomes visible again: nothing is on screen to recheck.
    refocus();
    await flush(KNOWLEDGE_RECHECK_MS * 2);
    expect(searches(request)).toHaveLength(1);
    fail = false;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await flush(50);
    expect(searches(request)).toHaveLength(2);
    expect(screen.getByRole("link", { name: "Return policy" })).toBeTruthy();
  });

  it("rechecks the results every minute and keeps them through a passing failure, marked", async () => {
    let answer: () => unknown = () => hits(RETURNS);
    const { request } = show({ "knowledge.documents.search": () => answer() }, "/knowledge?q=returns");
    await flush(50);
    await flush(KNOWLEDGE_RECHECK_MS / 2);
    expect(searches(request)).toHaveLength(1);
    answer = () => {
      throw new RpcError({ code: "INTERNAL", message: "Oops.", retryable: false });
    };
    await flush(KNOWLEDGE_RECHECK_MS / 2 + 100);
    expect(searches(request)).toHaveLength(2);
    expect(screen.getByText("Couldn't refresh. This may be out of date.")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Return policy" })).toBeTruthy();
    // The note does not stop the recheck: a refusal a minute later withdraws the results.
    answer = refuse("PERMISSION_DENIED", "forbidden");
    await flush(KNOWLEDGE_RECHECK_MS);
    expect(searches(request)).toHaveLength(3);
    expect(screen.getByText(/needs your workspace owner's permission/)).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Return policy" })).toBeNull();
  });

  it("does not show withdrawn results again after a later passing failure, nor ask again on a timer", async () => {
    let answer: () => unknown = () => hits(RETURNS);
    const { request } = show({ "knowledge.documents.search": () => answer() }, "/knowledge?q=returns");
    await flush(50);
    answer = refuse("NOT_IMPLEMENTED", "client_unavailable", "desktop");
    await flush(KNOWLEDGE_RECHECK_MS);
    expect(screen.queryByRole("link", { name: "Return policy" })).toBeNull();
    const calls = searches(request).length;
    await flush(KNOWLEDGE_RECHECK_MS * 2);
    expect(searches(request)).toHaveLength(calls);
    // Nor when the page becomes visible again: the withdrawn search is not sent unprompted.
    refocus();
    await flush(50);
    expect(searches(request)).toHaveLength(calls);
    expect(screen.queryByRole("link", { name: "Return policy" })).toBeNull();
    expect(screen.queryByText("Couldn't refresh. This may be out of date.")).toBeNull();
  });

  it("reads the results again when the page becomes visible, but not inside a rate limit's wait", async () => {
    let answer: () => unknown = () => hits(RETURNS);
    const { request } = show({ "knowledge.documents.search": () => answer() }, "/knowledge?q=returns");
    await flush(50);
    refocus();
    await flush(50);
    expect(searches(request)).toHaveLength(2);
    answer = () => {
      throw new RpcError({ code: "RATE_LIMITED", message: "Slow down.", retryable: true, retryAfterMs: 120_000 });
    };
    refocus();
    await flush(50);
    expect(searches(request)).toHaveLength(3);
    expect(screen.getByRole("link", { name: "Return policy" })).toBeTruthy();
    // Inside the server's wait, becoming visible again sends nothing; the timed recheck then
    // comes once the wait is over (see the next test).
    answer = () => hits(RETURNS);
    await flush(60_000);
    refocus();
    await flush(50);
    expect(searches(request)).toHaveLength(3);
  });

  it("waits as long as a rate limit asks before the next recheck", async () => {
    let answer: () => unknown = () => hits(RETURNS);
    const { request } = show({ "knowledge.documents.search": () => answer() }, "/knowledge?q=returns");
    await flush(50);
    answer = () => {
      throw new RpcError({ code: "RATE_LIMITED", message: "Slow down.", retryable: true, retryAfterMs: 120_000 });
    };
    await flush(KNOWLEDGE_RECHECK_MS + 100);
    expect(searches(request)).toHaveLength(2);
    expect(screen.getByRole("link", { name: "Return policy" })).toBeTruthy();
    answer = () => hits(RETURNS);
    await flush(KNOWLEDGE_RECHECK_MS);
    expect(searches(request)).toHaveLength(2);
    await flush(KNOWLEDGE_RECHECK_MS + 100);
    expect(searches(request)).toHaveLength(3);
  });

  it("never sends a search again when the browser comes back online, failed or held", async () => {
    let answer: () => unknown = () => {
      throw new RpcError({ code: "UNAVAILABLE", message: "Offline.", retryable: true });
    };
    const { request } = show({ "knowledge.documents.search": () => answer() }, "/knowledge?q=returns");
    await flush(50);
    expect(searches(request)).toHaveLength(1);
    reconnect();
    await flush(50);
    expect(searches(request)).toHaveLength(1);
    answer = () => hits(RETURNS);
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await flush(50);
    expect(screen.getByRole("link", { name: "Return policy" })).toBeTruthy();
    reconnect();
    await flush(50);
    expect(searches(request)).toHaveLength(2);
  });

  it("sends a search even while the browser reports no network, so it ends in an answer, not a wait", async () => {
    act(() => onlineManager.setOnline(false));
    try {
      const { request } = show({ "knowledge.documents.search": () => hits(RETURNS) }, "/knowledge?q=returns");
      await flush(50);
      expect(searches(request)).toHaveLength(1);
      expect(screen.getByRole("link", { name: "Return policy" })).toBeTruthy();
    } finally {
      act(() => onlineManager.setOnline(true));
    }
  });

  it("does not send a first search refused by a rate limit again on its own, even after the wait", async () => {
    const { request } = show(
      {
        "knowledge.documents.search": () => {
          throw new RpcError({ code: "RATE_LIMITED", message: "Slow down.", retryable: true, retryAfterMs: 30_000 });
        },
      },
      "/knowledge?q=returns",
    );
    await flush(50);
    expect(screen.queryByRole("table")).toBeNull();
    await flush(KNOWLEDGE_RECHECK_MS * 3);
    refocus();
    await flush(50);
    expect(searches(request)).toHaveLength(1);
  });

  it("says when the answer may leave matches out: it holds as many results as were asked for", async () => {
    const many = Array.from({ length: 50 }, (_, i) => ({ id: `${DOC.slice(0, -2)}${String(i).padStart(2, "0")}`, title: `Doc ${i}` }));
    show({ "knowledge.documents.search": () => hits(...many) }, "/knowledge?q=doc");
    await flush(50);
    expect(screen.getAllByRole("row")).toHaveLength(51);
    expect(screen.getByRole("status").textContent).toBe("Showing the 50 best matches. Add words to narrow the search.");
    cleanup();
    show({ "knowledge.documents.search": () => hits(...many.slice(0, 49)) }, "/knowledge?q=doc");
    await flush(50);
    expect(screen.getByRole("status").textContent).toBe("Documents found: 49");
    // 50 hits with a repeat and an unusable one show 48 documents, but the answer was still cut.
    cleanup();
    show({ "knowledge.documents.search": () => hits(...many.slice(0, 48), many[0], null) }, "/knowledge?q=doc");
    await flush(50);
    expect(screen.getAllByRole("row")).toHaveLength(49);
    expect(screen.getByRole("status").textContent).toBe("Showing the 48 best matches. Add words to narrow the search.");
  });

  it.each([
    ["web", "PERMISSION_DENIED", "forbidden", /needs your workspace owner's permission/],
    ["desktop", "PERMISSION_DENIED", "forbidden", /needs your workspace owner's permission/],
    ["web", "PERMISSION_DENIED", "scope_required", "You don't have access to this"],
    ["desktop", "PERMISSION_DENIED", "scope_required", "You don't have access to this"],
    ["web", "UNAVAILABLE", "client_unavailable", "Not available on this server"],
    ["desktop", "NOT_IMPLEMENTED", "client_unavailable", "Not available on this server"],
  ] as const)("shows the %s shape of %s %s as an answer, without a retry", async (shape, code, relay, text) => {
    const { request } = show({ "knowledge.documents.search": refuse(code, relay, shape) }, "/knowledge?q=returns");
    await flush(50);
    expect(screen.getByText(text)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    expect(screen.queryByRole("table")).toBeNull();
    await flush(KNOWLEDGE_RECHECK_MS * 2);
    expect(searches(request)).toHaveLength(1);
  });
});

/**
 * These run on real timers and wait for the debounce. Under fake timers, a search started by
 * typing (which writes `?q=` through the router) was sent but its answer never rendered, while
 * the same steps render on real timers; the cause was not pinned down. Typing itself is
 * synchronous, so a search sent before the pause would already be counted when checked.
 */
describe("Knowledge search as the person types", () => {
  afterEach(cleanup);
  const wait = { timeout: 3_000 };

  it("searches once typing pauses, puts the trimmed query in the address and keeps it on each result's link", async () => {
    const { request } = show({
      "knowledge.documents.list": () => ({ documents: [LISTED] }),
      "knowledge.documents.search": () => hits(RETURNS, PRICES),
    });
    await screen.findByRole("link", { name: "Listed only" });
    type("r");
    type("ret");
    type("  return policy ");
    // Well inside the pause the search waits for, nothing is sent yet.
    await act(() => new Promise((resolve) => setTimeout(resolve, KNOWLEDGE_SEARCH_DEBOUNCE_MS / 3)));
    expect(searches(request)).toEqual([]);
    const link = await screen.findByRole("link", { name: "Return policy" }, wait);
    // One search for the text the typing stopped at, trimmed, asking for the most the server returns.
    expect(searches(request)).toEqual([{ query: "return policy", limit: 50 }]);
    expect(link.getAttribute("href")).toBe(`/knowledge/${DOC}?q=return+policy`);
    expect(screen.getByRole("link", { name: "Price list" })).toBeTruthy();
    // The results replace the list.
    expect(screen.queryByRole("link", { name: "Listed only" })).toBeNull();
    expect(screen.getByRole("status").textContent).toBe("Documents found: 2");
    // What was typed stays as typed.
    expect(box().value).toBe("  return policy ");
  });

  it("drops the answer to an older search that arrives after the newer one", async () => {
    const slow = deferred<unknown>();
    const signals: AbortSignal[] = [];
    const { request } = show({
      "knowledge.documents.list": () => ({ documents: [] }),
      "knowledge.documents.search": (params: unknown, _emit: unknown, options?: RequestOptions) => {
        if (options?.signal) signals.push(options.signal);
        return (params as { query: string }).query === "slow" ? slow.promise : hits(PRICES);
      },
    });
    await screen.findByText("No documents yet");
    type("slow");
    await vi.waitFor(() => expect(searches(request)).toEqual([{ query: "slow", limit: 50 }]), wait);
    type("fast");
    await screen.findByRole("link", { name: "Price list" }, wait);
    // The older search was cancelled, and its late answer never reaches the screen.
    expect(signals[0]?.aborted).toBe(true);
    await act(async () => slow.resolve(hits(RETURNS)));
    expect(screen.queryByRole("link", { name: "Return policy" })).toBeNull();
    expect(screen.getByRole("link", { name: "Price list" })).toBeTruthy();
    expect(searches(request)).toEqual([
      { query: "slow", limit: 50 },
      { query: "fast", limit: 50 },
    ]);
  });

  it("returns to the plain list at once when the search is cleared or only spaces are left", async () => {
    const { request } = show(
      {
        "knowledge.documents.list": () => ({ documents: [LISTED] }),
        "knowledge.documents.search": () => hits(RETURNS),
      },
      "/knowledge?q=returns",
    );
    await screen.findByRole("link", { name: "Return policy" });
    expect(box().value).toBe("returns");
    expect(methodCalls(request, "knowledge.documents.list")).toHaveLength(0);
    type("  \u3000");
    const listed = await screen.findByRole("link", { name: "Listed only" }, { timeout: 300 });
    expect(listed.getAttribute("href")).toBe(`/knowledge/${LISTED.id}`);
    // Escape empties the box as well, but not the one that cancels a word in an input method.
    type("returns");
    await screen.findByRole("link", { name: "Return policy" }, wait);
    fireEvent.keyDown(box(), { key: "Escape", isComposing: true });
    fireEvent.keyDown(box(), { key: "Escape", keyCode: 229 });
    expect(box().value).toBe("returns");
    fireEvent.keyDown(box(), { key: "Escape" });
    expect(box().value).toBe("");
    await screen.findByRole("link", { name: "Listed only" }, { timeout: 300 });
    expect(searches(request)).toEqual([
      { query: "returns", limit: 50 },
      { query: "returns", limit: 50 },
    ]);
  });

  it("forgets the results once left, so coming back from a document shows nothing from before", async () => {
    let answer: () => unknown = () => hits(RETURNS);
    show(
      {
        "knowledge.documents.search": () => answer(),
        "knowledge.documents.get": () => ({ document: { ...RETURNS, content: "Refund in 7 days." } }),
      },
      "/knowledge?q=returns",
    );
    fireEvent.click(await screen.findByRole("link", { name: "Return policy" }));
    await screen.findByText("Refund in 7 days.");
    // Back to the search (its link keeps `?q=`), whose next answer never comes.
    answer = () => new Promise<never>(() => {});
    fireEvent.click(screen.getByRole("link", { name: "Back to documents" }));
    await vi.waitFor(() => expect(document.querySelector('[aria-busy="true"]')).toBeTruthy(), wait);
    expect(box().value).toBe("returns");
    expect(screen.queryByRole("link", { name: "Return policy" })).toBeNull();
  });

  it("searches every document: typing drops the list filter, and a filter link leaves the search", async () => {
    const { request } = show(
      {
        "knowledge.documents.list": () => ({ documents: [LISTED] }),
        "knowledge.documents.search": () => hits(RETURNS),
      },
      "/knowledge?filter=team",
    );
    await screen.findByRole("link", { name: "Listed only" });
    expect(screen.getByRole("link", { name: "Team" }).getAttribute("aria-current")).toBe("page");
    type("returns");
    const link = await screen.findByRole("link", { name: "Return policy" }, wait);
    expect(link.getAttribute("href")).toBe(`/knowledge/${DOC}?q=returns`);
    expect(screen.getByRole("link", { name: "Team" }).getAttribute("aria-current")).toBeNull();
    expect(searches(request)).toEqual([{ query: "returns", limit: 50 }]);
    fireEvent.click(screen.getByRole("link", { name: "Personal" }));
    await screen.findByRole("link", { name: "Listed only" });
    expect(box().value).toBe("");
    expect(methodCalls(request, "knowledge.documents.list").at(-1)?.[1]).toEqual({ filter: "personal" });
    expect(searches(request)).toHaveLength(1);
  });

  it("keeps one live region through loading and a change of query, changing only its words", async () => {
    show(
      {
        "knowledge.documents.search": (params: unknown) =>
          (params as { query: string }).query === "returns" ? hits(RETURNS) : hits(PRICES, RETURNS),
      },
      "/knowledge?q=returns",
    );
    await screen.findByRole("link", { name: "Return policy" });
    const region = screen.getByRole("status");
    expect(region.textContent).toBe("Documents found: 1");
    type("prices");
    await screen.findByRole("link", { name: "Price list" }, wait);
    expect(screen.getByRole("status")).toBe(region);
    expect(region.textContent).toBe("Documents found: 2");
    type("x".repeat(501));
    await vi.waitFor(() => expect(region.textContent).toBe("This search is too long to send."), wait);
    expect(region.isConnected).toBe(true);
  });

  it("sends a new search typed while a rate limit holds back the last one", async () => {
    const { request } = show(
      {
        "knowledge.documents.search": (params: unknown) => {
          if ((params as { query: string }).query === "returns") {
            throw new RpcError({ code: "RATE_LIMITED", message: "Slow down.", retryable: true, retryAfterMs: 120_000 });
          }
          return hits(PRICES);
        },
      },
      "/knowledge?q=returns",
    );
    await vi.waitFor(() => expect(searches(request)).toHaveLength(1), wait);
    type("prices");
    await screen.findByRole("link", { name: "Price list" }, wait);
    expect(searches(request)).toEqual([
      { query: "returns", limit: 50 },
      { query: "prices", limit: 50 },
    ]);
  });

  it("lets a filter link chosen while typing pauses win: the half-typed search is never sent", async () => {
    const { request } = show(
      {
        "knowledge.documents.list": () => ({ documents: [LISTED] }),
        "knowledge.documents.search": () => hits(RETURNS),
      },
      "/knowledge?filter=team",
    );
    await screen.findByRole("link", { name: "Listed only" });
    type("returns");
    fireEvent.click(screen.getByRole("link", { name: "Personal" }));
    await vi.waitFor(() => expect(methodCalls(request, "knowledge.documents.list").at(-1)?.[1]).toEqual({ filter: "personal" }), wait);
    await act(() => new Promise((resolve) => setTimeout(resolve, KNOWLEDGE_SEARCH_DEBOUNCE_MS * 2)));
    expect(searches(request)).toEqual([]);
    expect(box().value).toBe("");
    expect(screen.getByRole("link", { name: "Personal" }).getAttribute("aria-current")).toBe("page");
    expect(screen.getByRole("link", { name: "Listed only" })).toBeTruthy();
  });

  it.each([
    ["Personal", "/knowledge?filter=personal", { filter: "personal" }],
    ["All documents", "/knowledge", {}],
  ] as const)(
    "lets a link to the filter already shown (%s) cancel a search still waiting for typing to pause",
    async (name, path, listed) => {
      const { request } = show(
        {
          "knowledge.documents.list": () => ({ documents: [LISTED] }),
          "knowledge.documents.search": () => hits(RETURNS),
        },
        path,
      );
      await screen.findByRole("link", { name: "Listed only" });
      type("returns");
      fireEvent.click(screen.getByRole("link", { name }));
      await act(() => new Promise((resolve) => setTimeout(resolve, KNOWLEDGE_SEARCH_DEBOUNCE_MS * 2)));
      expect(searches(request)).toEqual([]);
      expect(box().value).toBe("");
      expect(screen.getByRole("link", { name }).getAttribute("aria-current")).toBe("page");
      expect(screen.getByRole("link", { name: "Listed only" })).toBeTruthy();
      expect(methodCalls(request, "knowledge.documents.list")[0]?.[1]).toEqual(listed);
    },
  );
});
