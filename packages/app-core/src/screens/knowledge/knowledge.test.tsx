// @vitest-environment jsdom
import { RpcError } from "@dewee/core";
import { focusManager, onlineManager } from "@tanstack/react-query";
import { act, cleanup, fireEvent, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { expectSwitchedOff, type Handlers, rejectWith, renderScreen } from "../../features/agents/screen-test-harness";
import KnowledgeScreen from ".";
import { KNOWLEDGE_RECHECK_MS } from "./use-documents";

afterEach(cleanup);

const DOC = "6f1d2c3b-4a5e-4f60-8a7b-9c0d1e2f3a4b";
const ROUTE = "/knowledge/:documentId?";
const RETURNS = {
  id: DOC,
  title: "Return policy",
  path: "policies/returns.md",
  docType: "markdown",
  scope: "shared",
  summary: "How returns work",
  updatedAt: "2026-12-10T08:00:00Z",
};

const show = (handlers: Handlers, path = "/knowledge") => renderScreen(<KnowledgeScreen />, { handlers, path, route: ROUTE });

/** A refusal as the hosts hand it over: the RPC code with the relay's own code. */
const refuse =
  (code: string, relayCode: string, retryable = false) =>
  () => {
    throw new RpcError({ code, message: relayCode, retryable, details: { relayCode } });
  };

const methodCalls = (request: { mock: { calls: unknown[][] } }, method: string) => request.mock.calls.filter((c) => c[0] === method);

/** Hides the page and shows it again (what `visibilitychange` reports), which reads an open document again. */
function refocus() {
  act(() => {
    focusManager.setFocused(false);
    focusManager.setFocused(true);
  });
}

describe("Knowledge documents on a server that serves Knowledge", () => {
  it("lists the documents this person may read, with writes switched off and no sample data", async () => {
    const { request } = show({
      "knowledge.documents.list": () => ({ documents: [RETURNS, { id: DOC.replace("6f", "7f"), scope: "personal" }] }),
    });
    const link = await screen.findByRole("link", { name: "Return policy" });
    expect(link.getAttribute("href")).toBe(`/knowledge/${DOC}`);
    const table = screen.getByRole("table");
    expect(within(table).getByText("Whole workspace")).toBeTruthy();
    expect(within(table).getByText("One agent")).toBeTruthy();
    expect(within(table).getByRole("link", { name: "Untitled document" })).toBeTruthy();
    expect(screen.queryByText("DEMO DATA")).toBeNull();
    expect(document.body.textContent).not.toContain("Chính sách đổi trả");
    expect(methodCalls(request, "knowledge.documents.list")[0]?.[1]).toEqual({});
    for (const name of ["Connect Drive", "Add document"]) expectSwitchedOff(screen.getByRole("button", { name }), request);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("asks for the filter in the address and keeps it on the link to a document", async () => {
    const { request } = show({ "knowledge.documents.list": () => ({ documents: [RETURNS] }) }, "/knowledge?filter=team");
    const link = await screen.findByRole("link", { name: "Return policy" });
    expect(link.getAttribute("href")).toBe(`/knowledge/${DOC}?filter=team`);
    expect(methodCalls(request, "knowledge.documents.list")[0]?.[1]).toEqual({ filter: "team" });
    expect(screen.getByRole("link", { name: "Team" }).getAttribute("aria-current")).toBe("page");
  });

  it("says when there are no documents, without offering an action the server does not serve", async () => {
    show({ "knowledge.documents.list": () => ({ documents: [] }) });
    expect(await screen.findByText("No documents yet")).toBeTruthy();
    expect(screen.queryByRole("table")).toBeNull();
    expect(screen.getAllByRole("button", { name: "Add document" }).every((b) => b.getAttribute("aria-disabled") === "true")).toBe(true);
  });

  it("reads the next page under the cursor the server gave, and ends where it gives none", async () => {
    const second = { ...RETURNS, id: DOC.replace("6f", "8f"), title: "Price list" };
    const { request } = show({
      "knowledge.documents.list": (params) =>
        (params as { cursor?: string }).cursor === "eyJwIjoyfQ"
          ? { documents: [second] }
          : { documents: [RETURNS], nextCursor: "eyJwIjoyfQ" },
    });
    fireEvent.click(await screen.findByRole("button", { name: "Show more" }));
    expect(await screen.findByRole("link", { name: "Price list" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Return policy" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Show more" })).toBeNull();
    expect(methodCalls(request, "knowledge.documents.list").map((c) => c[1])).toEqual([{}, { cursor: "eyJwIjoyfQ" }]);
  });

  it("tells a member the document rule does not admit who can let them in, without a retry", async () => {
    const { request } = show({ "knowledge.documents.list": refuse("PERMISSION_DENIED", "forbidden") });
    expect(await screen.findByText(/needs your workspace owner's permission/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    expect(screen.queryByRole("table")).toBeNull();
    expect(methodCalls(request, "knowledge.documents.list")).toHaveLength(1);
  });

  it.each([
    ["the group switched off", refuse("UNAVAILABLE", "client_unavailable"), "Not available on this server"],
    ["a sign-in without the knowledge scope", refuse("PERMISSION_DENIED", "scope_required"), "You don't have access to this"],
    ["a server without the route", rejectWith("NOT_IMPLEMENTED"), "Not available on this server"],
  ])("shows an unavailable state, not a retry, for %s", async (_name, handler, title) => {
    const { request } = show({ "knowledge.documents.list": handler });
    expect(await screen.findByText(title)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    expect(screen.queryByRole("table")).toBeNull();
    expect(methodCalls(request, "knowledge.documents.list")).toHaveLength(1);
  });

  it("drops every page read before when Show more is refused", async () => {
    show({
      "knowledge.documents.list": (params) => {
        if ((params as { cursor?: string }).cursor)
          throw new RpcError({ code: "PERMISSION_DENIED", message: "No.", details: { relayCode: "forbidden" } });
        return { documents: [RETURNS], nextCursor: "eyJwIjoyfQ" };
      },
    });
    fireEvent.click(await screen.findByRole("button", { name: "Show more" }));
    expect(await screen.findByText(/needs your workspace owner's permission/)).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Return policy" })).toBeNull();
  });
});

describe("one Knowledge document", () => {
  const open = (handlers: Handlers) => show(handlers, `/knowledge/${DOC}`);

  it("shows what the server sends, its text as plain text, and the fields it does not send as not reported", async () => {
    const { request } = open({
      "knowledge.documents.get": () => ({ document: { ...RETURNS, content: "<b>Keep the receipt</b>\nRefund in 7 days." } }),
    });
    expect(await screen.findByRole("heading", { name: "Return policy" })).toBeTruthy();
    expect(methodCalls(request, "knowledge.documents.get")[0]?.[1]).toEqual({ documentId: DOC });
    expect(methodCalls(request, "knowledge.documents.list")).toHaveLength(0);
    // Markup in a document is text, never rendered.
    expect(screen.getByText(/<b>Keep the receipt<\/b>/)).toBeTruthy();
    expect(document.querySelector("article b")?.textContent).not.toBe("Keep the receipt");
    expect(screen.getByText("policies/returns.md")).toBeTruthy();
    expect(screen.getByText("How returns work")).toBeTruthy();
    const field = (label: string) => screen.getByText(label, { selector: "dt" }).nextElementSibling?.textContent;
    expect(field("For")).toBe("Whole workspace");
    expect(field("Type")).toBe("markdown");
    // The server names neither an owner nor the agents that read it: nothing is derived.
    expect(field("Owner")).toContain("Not reported by your server");
    expect(field("Agents that read it")).toContain("Not reported by your server");
    expect(field("Added")).toContain("Not reported by your server");
    for (const name of ["Share", "Remove"]) expectSwitchedOff(screen.getByRole("button", { name }), request);
    expect(screen.getByRole("link", { name: "Back to documents" }).getAttribute("href")).toBe("/knowledge");
  });

  it("tells an empty document apart from one whose text was not sent", async () => {
    open({ "knowledge.documents.get": () => ({ document: { ...RETURNS, content: "" } }) });
    expect(await screen.findByText("This document has no text.")).toBeTruthy();
    cleanup();
    open({ "knowledge.documents.get": () => ({ document: RETURNS }) });
    expect(await screen.findByText("Your server didn't send this document's text.")).toBeTruthy();
  });

  it("says a missing or hidden document is not available, without a retry", async () => {
    const { request } = open({ "knowledge.documents.get": refuse("NOT_FOUND", "not_found") });
    expect(await screen.findByText(/It may have been removed, or you can no longer open it/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    expect(methodCalls(request, "knowledge.documents.get")).toHaveLength(1);
  });

  it("asks nothing for an address that is not a document id", async () => {
    const { request } = show({}, "/knowledge/..%2Fentities");
    expect(await screen.findByText(/It may have been removed, or you can no longer open it/)).toBeTruthy();
    expect(request).not.toHaveBeenCalled();
  });

  it.each([
    ["removed or hidden", refuse("NOT_FOUND", "not_found"), /you can no longer open it/],
    ["access revoked", refuse("PERMISSION_DENIED", "forbidden"), /needs your workspace owner's permission/],
    ["the group switched off", refuse("UNAVAILABLE", "client_unavailable"), /Not available on this server/],
  ])("takes the text off the screen when the document is %s while open", async (_name, refusal, notice) => {
    let refused = false;
    open({
      "knowledge.documents.get": () => {
        if (refused) return refusal();
        return { document: { ...RETURNS, content: "Refund in 7 days." } };
      },
    });
    expect(await screen.findByText("Refund in 7 days.")).toBeTruthy();
    refused = true;
    refocus();
    expect(await screen.findByText(notice)).toBeTruthy();
    expect(screen.queryByText("Refund in 7 days.")).toBeNull();
    expect(screen.queryByRole("heading", { name: "Return policy" })).toBeNull();
  });

  it("keeps the text, marked as possibly out of date, when a refresh fails for a passing reason", async () => {
    let fail = false;
    open({
      "knowledge.documents.get": () => {
        if (fail) throw new RpcError({ code: "INTERNAL", message: "Oops.", retryable: false });
        return { document: { ...RETURNS, content: "Refund in 7 days." } };
      },
    });
    expect(await screen.findByText("Refund in 7 days.")).toBeTruthy();
    fail = true;
    refocus();
    expect(await screen.findByText("Couldn't refresh. This may be out of date.")).toBeTruthy();
    expect(screen.getByText("Refund in 7 days.")).toBeTruthy();
  });
});

/** A refusal as the desktop host hands it over: the RPC code with the relay's code and HTTP status. */
const refuseOnDesktop = (code: string, relayCode: string, status: number) => () => {
  throw new RpcError({ code, message: relayCode, details: { relay_code: relayCode, status } });
};

/** A read nobody answered (a lost connection): passing, so it never withdraws what was read. */
const noAnswer = () => {
  throw new Error("socket closed");
};

/** An answer that never comes, so the screen stays loading. */
const hang = () => new Promise<never>(() => {});

const ROW = { ...RETURNS, id: DOC.replace("6f", "9f"), title: "Price list" };
const busy = () => document.querySelector('[aria-busy="true"]');
const withText = { document: { ...RETURNS, content: "Refund in 7 days." } };

describe("Knowledge rechecks and withdrawals", () => {
  const flush = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
  beforeEach(() => vi.useFakeTimers({ shouldAdvanceTime: true }));
  afterEach(() => {
    cleanup();
    act(() => onlineManager.setOnline(true));
    vi.useRealTimers();
  });

  /** A read whose answer the test changes: the text, a refusal, or a passing failure. */
  function served(first: () => unknown) {
    const state = { answer: first };
    return { state, handler: () => state.answer() };
  }

  it("reads an open document again every minute", async () => {
    const doc = served(() => withText);
    const { request } = show({ "knowledge.documents.get": doc.handler }, `/knowledge/${DOC}`);
    await flush(50);
    expect(screen.getByText("Refund in 7 days.")).toBeTruthy();
    expect(methodCalls(request, "knowledge.documents.get")).toHaveLength(1);
    await flush(KNOWLEDGE_RECHECK_MS / 2);
    expect(methodCalls(request, "knowledge.documents.get")).toHaveLength(1);
    await flush(KNOWLEDGE_RECHECK_MS / 2 + 100);
    expect(methodCalls(request, "knowledge.documents.get")).toHaveLength(2);
  });

  it("keeps reading an open document after a passing failure, and takes the text off once refused", async () => {
    const doc = served(() => withText);
    const { request } = show({ "knowledge.documents.get": doc.handler }, `/knowledge/${DOC}`);
    await flush(50);
    doc.state.answer = () => {
      throw new RpcError({ code: "INTERNAL", message: "Oops.", retryable: false });
    };
    await flush(KNOWLEDGE_RECHECK_MS);
    expect(screen.getByText("Couldn't refresh. This may be out of date.")).toBeTruthy();
    expect(screen.getByText("Refund in 7 days.")).toBeTruthy();
    const calls = methodCalls(request, "knowledge.documents.get").length;
    // The note does not stop the minute's recheck: access taken away meanwhile is still noticed.
    doc.state.answer = refuse("PERMISSION_DENIED", "forbidden");
    await flush(KNOWLEDGE_RECHECK_MS);
    expect(methodCalls(request, "knowledge.documents.get")).toHaveLength(calls + 1);
    expect(screen.getByText(/needs your workspace owner's permission/)).toBeTruthy();
    expect(screen.queryByText("Refund in 7 days.")).toBeNull();
  });

  it("does not show withdrawn text again after a later passing failure, nor ask again on a timer", async () => {
    const doc = served(() => withText);
    const { request } = show({ "knowledge.documents.get": doc.handler }, `/knowledge/${DOC}`);
    await flush(50);
    doc.state.answer = refuse("NOT_FOUND", "not_found");
    await flush(KNOWLEDGE_RECHECK_MS);
    expect(screen.getByText(/you can no longer open it/)).toBeTruthy();
    const calls = methodCalls(request, "knowledge.documents.get").length;
    // Nothing is held, so the timer stops: a refused document is not asked for again unprompted.
    await flush(KNOWLEDGE_RECHECK_MS * 2);
    expect(methodCalls(request, "knowledge.documents.get")).toHaveLength(calls);
    // A refocus reads again; nobody answers, and still nothing read before comes back.
    doc.state.answer = noAnswer;
    refocus();
    await flush(5_000);
    expect(methodCalls(request, "knowledge.documents.get").length).toBeGreaterThan(calls);
    expect(screen.queryByText("Refund in 7 days.")).toBeNull();
    expect(screen.queryByRole("heading", { name: "Return policy" })).toBeNull();
    expect(screen.queryByText("Couldn't refresh. This may be out of date.")).toBeNull();
    // A successful read shows it again: access was given back.
    doc.state.answer = () => withText;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await flush(50);
    expect(screen.getByText("Refund in 7 days.")).toBeTruthy();
  });

  it("forgets a document once it is closed, so opening it again shows nothing from before", async () => {
    const doc = served(() => withText);
    show({ "knowledge.documents.get": doc.handler, "knowledge.documents.list": () => ({ documents: [RETURNS] }) }, `/knowledge/${DOC}`);
    await flush(50);
    expect(screen.getByText("Refund in 7 days.")).toBeTruthy();
    fireEvent.click(screen.getByRole("link", { name: "Back to documents" }));
    await flush(50);
    doc.state.answer = hang;
    fireEvent.click(screen.getByRole("link", { name: "Return policy" }));
    await flush(50);
    expect(busy()).toBeTruthy();
    expect(screen.queryByText("Refund in 7 days.")).toBeNull();
  });

  it("shows loading placeholders while the list and a document are first read", async () => {
    show({ "knowledge.documents.list": hang });
    await flush(50);
    expect(busy()).toBeTruthy();
    expect(screen.queryByRole("table")).toBeNull();
    cleanup();
    show({ "knowledge.documents.get": hang }, `/knowledge/${DOC}`);
    await flush(50);
    expect(busy()).toBeTruthy();
    expect(screen.queryByRole("article")).toBeNull();
  });

  it("reads the open list again every minute and withdraws revoked rows for good", async () => {
    const list = served(() => ({ documents: [RETURNS] }));
    const { request } = show({ "knowledge.documents.list": list.handler });
    await flush(50);
    expect(screen.getByRole("link", { name: "Return policy" })).toBeTruthy();
    list.state.answer = refuse("PERMISSION_DENIED", "forbidden");
    await flush(KNOWLEDGE_RECHECK_MS);
    expect(methodCalls(request, "knowledge.documents.list")).toHaveLength(2);
    expect(screen.getByText(/needs your workspace owner's permission/)).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Return policy" })).toBeNull();
    // A later read nobody answers does not bring the rows back.
    list.state.answer = noAnswer;
    refocus();
    await flush(5_000);
    expect(methodCalls(request, "knowledge.documents.list").length).toBeGreaterThan(2);
    expect(screen.queryByRole("link", { name: "Return policy" })).toBeNull();
    expect(screen.queryByRole("table")).toBeNull();
  });

  it("keeps the list after a passing refresh failure with a note, and keeps rechecking it", async () => {
    const list = served(() => ({ documents: [RETURNS] }));
    const { request } = show({ "knowledge.documents.list": list.handler });
    await flush(50);
    list.state.answer = () => {
      throw new RpcError({ code: "INTERNAL", message: "Oops.", retryable: false });
    };
    await flush(KNOWLEDGE_RECHECK_MS);
    expect(screen.getByText("Couldn't refresh. This may be out of date.")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Return policy" })).toBeTruthy();
    const calls = methodCalls(request, "knowledge.documents.list").length;
    list.state.answer = refuse("NOT_IMPLEMENTED", "client_unavailable");
    await flush(KNOWLEDGE_RECHECK_MS);
    expect(methodCalls(request, "knowledge.documents.list")).toHaveLength(calls + 1);
    expect(screen.getByText("Not available on this server")).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Return policy" })).toBeNull();
  });

  it("does not repaint revoked rows from memory when the list is opened again", async () => {
    const list = served(() => ({ documents: [RETURNS] }));
    show({ "knowledge.documents.list": list.handler, "knowledge.documents.get": () => withText });
    await flush(50);
    fireEvent.click(screen.getByRole("link", { name: "Return policy" }));
    await flush(50);
    list.state.answer = hang;
    fireEvent.click(screen.getByRole("link", { name: "Back to documents" }));
    await flush(50);
    expect(busy()).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Return policy" })).toBeNull();
  });

  it("keeps the pages read when Show more fails for a passing reason, and offers it again", async () => {
    let failMore = true;
    show({
      "knowledge.documents.list": (params) => {
        if (!(params as { cursor?: string }).cursor) return { documents: [RETURNS], nextCursor: "eyJwIjoyfQ" };
        if (failMore) throw new RpcError({ code: "UNAVAILABLE", message: "Busy.", retryable: true });
        return { documents: [ROW] };
      },
    });
    await flush(50);
    fireEvent.click(screen.getByRole("button", { name: "Show more" }));
    await flush(5_000);
    expect(screen.getByText("Couldn't load more documents.")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Return policy" })).toBeTruthy();
    // A failed further page is not a stale list.
    expect(screen.queryByText("Couldn't refresh. This may be out of date.")).toBeNull();
    failMore = false;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await flush(50);
    expect(screen.getByRole("link", { name: "Price list" })).toBeTruthy();
    expect(screen.queryByText("Couldn't load more documents.")).toBeNull();
  });

  it("lists a document once when it moved between pages, reading the list again from the top", async () => {
    const third = { ...RETURNS, id: DOC.replace("6f", "af"), title: "Supplier terms" };
    const rows = [RETURNS, ROW, third];
    const { request } = show({
      "knowledge.documents.list": (params) => {
        const at = Number((params as { cursor?: string }).cursor?.slice(1) ?? 0);
        return { documents: rows.slice(at, at + 2), ...(at + 2 < rows.length ? { nextCursor: `c${at + 2}` } : {}) };
      },
    });
    await flush(50);
    // A new document goes on top before the next page, so the next page repeats one already listed.
    rows.unshift({ ...RETURNS, id: DOC.replace("6f", "bf"), title: "New hire guide" });
    fireEvent.click(screen.getByRole("button", { name: "Show more" }));
    await flush(100);
    const names = within(screen.getByRole("table"))
      .getAllByRole("link")
      .map((a) => a.textContent);
    expect(names).toEqual(["New hire guide", "Return policy", "Price list", "Supplier terms"]);
    expect(methodCalls(request, "knowledge.documents.list").map((c) => c[1])).toEqual([{}, { cursor: "c2" }, {}, { cursor: "c2" }]);
  });

  it("shows a document once, with no second row, when the server lists it on two pages", async () => {
    const third = { ...RETURNS, id: DOC.replace("6f", "af"), title: "Supplier terms" };
    const { request } = show({
      "knowledge.documents.list": (params) =>
        (params as { cursor?: string }).cursor ? { documents: [ROW, third] } : { documents: [RETURNS, ROW], nextCursor: "c2" },
    });
    await flush(50);
    fireEvent.click(screen.getByRole("button", { name: "Show more" }));
    await flush(100);
    const names = within(screen.getByRole("table"))
      .getAllByRole("link")
      .map((a) => a.textContent);
    expect(names).toEqual(["Return policy", "Price list", "Supplier terms"]);
    // The repeat is read again from the top once, not in a loop.
    expect(methodCalls(request, "knowledge.documents.list")).toHaveLength(4);
  });

  it("waits out a rate limit's longer wait before the next timed read", async () => {
    const doc = served(() => withText);
    const { request } = show({ "knowledge.documents.get": doc.handler }, `/knowledge/${DOC}`);
    await flush(50);
    doc.state.answer = () => {
      throw new RpcError({ code: "RATE_LIMITED", message: "Slow down.", retryable: true, retryAfterMs: 120_000 });
    };
    await flush(KNOWLEDGE_RECHECK_MS);
    expect(methodCalls(request, "knowledge.documents.get")).toHaveLength(2);
    expect(screen.getByText("Couldn't refresh. This may be out of date.")).toBeTruthy();
    // A minute later the server's two minutes are not over: nothing is asked.
    await flush(KNOWLEDGE_RECHECK_MS);
    expect(methodCalls(request, "knowledge.documents.get")).toHaveLength(2);
    await flush(KNOWLEDGE_RECHECK_MS + 1_000);
    expect(methodCalls(request, "knowledge.documents.get")).toHaveLength(3);
  });

  it("does not call the list out of date while a recheck after a failed Show more is still reading", async () => {
    let first: () => unknown = () => ({ documents: [RETURNS], nextCursor: "eyJwIjoyfQ" });
    show({
      "knowledge.documents.list": (params) => {
        if (!(params as { cursor?: string }).cursor) return first();
        throw new RpcError({ code: "INTERNAL", message: "Oops.", retryable: false });
      },
    });
    await flush(50);
    fireEvent.click(screen.getByRole("button", { name: "Show more" }));
    await flush(100);
    expect(screen.getByText("Couldn't load more documents.")).toBeTruthy();
    first = hang;
    await flush(KNOWLEDGE_RECHECK_MS);
    expect(screen.getByRole("link", { name: "Return policy" })).toBeTruthy();
    expect(screen.queryByText("Couldn't refresh. This may be out of date.")).toBeNull();
  });

  it("does not read the loaded pages again when a further page fails, so its notice stays", async () => {
    const third = { ...RETURNS, id: DOC.replace("6f", "af"), title: "Supplier terms" };
    const { request } = show({
      "knowledge.documents.list": (params) => {
        const cursor = (params as { cursor?: string }).cursor;
        if (cursor === "c4") throw new RpcError({ code: "INTERNAL", message: "Oops.", retryable: false });
        // The server lists Price list on two pages, so the second page repeats it each time.
        return cursor ? { documents: [ROW, third], nextCursor: "c4" } : { documents: [RETURNS, ROW], nextCursor: "c2" };
      },
    });
    await flush(50);
    fireEvent.click(screen.getByRole("button", { name: "Show more" }));
    await flush(100);
    expect(methodCalls(request, "knowledge.documents.list")).toHaveLength(4);
    fireEvent.click(screen.getByRole("button", { name: "Show more" }));
    await flush(100);
    expect(methodCalls(request, "knowledge.documents.list").map((c) => c[1])).toEqual([
      {},
      { cursor: "c2" },
      {},
      { cursor: "c2" },
      { cursor: "c4" },
    ]);
    expect(screen.getByText("Couldn't load more documents.")).toBeTruthy();
  });

  it("offers a retry instead of loading forever when the device is offline", async () => {
    act(() => onlineManager.setOnline(false));
    show({ "knowledge.documents.list": noAnswer });
    await flush(5_000);
    expect(busy()).toBeNull();
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
  });

  it("marks an open document as possibly out of date when a recheck finds the device offline", async () => {
    const doc = served(() => withText);
    show({ "knowledge.documents.get": doc.handler }, `/knowledge/${DOC}`);
    await flush(50);
    act(() => onlineManager.setOnline(false));
    doc.state.answer = noAnswer;
    await flush(KNOWLEDGE_RECHECK_MS + 5_000);
    expect(screen.getByText("Couldn't refresh. This may be out of date.")).toBeTruthy();
    expect(screen.getByText("Refund in 7 days.")).toBeTruthy();
  });
});

describe("Knowledge refusals as the desktop host hands them over", () => {
  it.each([
    [
      "a member the read rule does not admit",
      refuseOnDesktop("PERMISSION_DENIED", "forbidden", 403),
      /needs your workspace owner's permission/,
    ],
    ["a sign-in without the knowledge scope", refuseOnDesktop("PERMISSION_DENIED", "scope_required", 403), /You don't have access to this/],
    ["the group switched off", refuseOnDesktop("NOT_IMPLEMENTED", "client_unavailable", 404), /Not available on this server/],
  ])("shows the list's state for %s, without a retry", async (_name, handler, notice) => {
    const { request } = show({ "knowledge.documents.list": handler });
    expect(await screen.findByText(notice)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    expect(screen.queryByRole("table")).toBeNull();
    expect(methodCalls(request, "knowledge.documents.list")).toHaveLength(1);
  });

  it.each([
    ["access is revoked", refuseOnDesktop("PERMISSION_DENIED", "forbidden", 403), /needs your workspace owner's permission/],
    ["the scope is withheld", refuseOnDesktop("PERMISSION_DENIED", "scope_required", 403), /You don't have access to this/],
    ["the group is switched off", refuseOnDesktop("NOT_IMPLEMENTED", "client_unavailable", 404), /Not available on this server/],
    ["it is removed or hidden", refuseOnDesktop("NOT_FOUND", "not_found", 404), /you can no longer open it/],
  ])("takes an open document's text off the screen when %s", async (_name, refusal, notice) => {
    let refused = false;
    show({ "knowledge.documents.get": () => (refused ? refusal() : withText) }, `/knowledge/${DOC}`);
    expect(await screen.findByText("Refund in 7 days.")).toBeTruthy();
    refused = true;
    refocus();
    expect(await screen.findByText(notice)).toBeTruthy();
    expect(screen.queryByText("Refund in 7 days.")).toBeNull();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });
});

describe("Knowledge in demo builds", () => {
  it("opens the add-document flow in demo, with the upload itself switched off", async () => {
    const { request } = renderScreen(<KnowledgeScreen />, { demo: true, path: "/knowledge", route: ROUTE });
    await screen.findByText("Chính sách đổi trả 2026.pdf");
    screen.getAllByRole("button", { name: "Add document" })[0]?.click();
    const dialog = await screen.findByRole("dialog");
    const submit = [...dialog.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === "Add document");
    expect(submit).toBeDefined();
    if (submit) expectSwitchedOff(submit, request);
    expect(request).not.toHaveBeenCalled();
  });

  it("explains the Drive browser hand-off in demo, with the hand-off itself switched off", async () => {
    const { request } = renderScreen(<KnowledgeScreen />, { demo: true, path: "/knowledge", route: ROUTE });
    await screen.findByText("Chính sách đổi trả 2026.pdf");
    screen.getByRole("button", { name: "Connect Drive" }).click();
    await screen.findByRole("dialog");
    expectSwitchedOff(screen.getByRole("button", { name: "Continue in browser" }), request);
    expect(request).not.toHaveBeenCalled();
  });
});
