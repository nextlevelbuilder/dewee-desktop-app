// @vitest-environment jsdom
import { RpcError } from "@dewee/core";
import { focusManager } from "@tanstack/react-query";
import { act, cleanup, fireEvent, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { expectSwitchedOff, type Handlers, rejectWith, renderScreen } from "../../features/agents/screen-test-harness";
import KnowledgeScreen from ".";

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

/** Moves the window out of focus and back, which reads an open document again. */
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
