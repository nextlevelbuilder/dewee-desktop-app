// @vitest-environment jsdom
import { cleanup, fireEvent, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import InboxScreen from "../../screens/inbox";
import { conversationReturnPath } from "../../screens/inbox/return-route";
import { scopeOf } from "../conversation/scope";
import { reviewLinkState, safeReturnPath } from "./return-path";
import { renderScreen, WORK_TEST_USER, WORK_TEST_WORKSPACE } from "./test-utils";

/** The history state the approval card gives a link it opens for the test session. */
const STAMP = reviewLinkState(scopeOf({ user: WORK_TEST_USER, workspace: WORK_TEST_WORKSPACE }));

const APPROVAL = {
  id: "apv-1",
  commandSummary: "Send restock quote",
  command: "python send_quote.py --quote 142",
  approveAllowed: true,
  agentId: "agent-1",
  riskClass: "external_send",
  status: "pending",
  createdAt: Date.now() - 60_000,
  expiresAt: Date.now() + 3_600_000,
};

function renderReview(from?: string, approve?: () => unknown, state: unknown = STAMP) {
  const query = from === undefined ? "" : `&from=${encodeURIComponent(from)}`;
  let pending = [APPROVAL];
  return renderScreen(InboxScreen, {
    path: `/inbox?review=apv-1${query}`,
    pattern: "/inbox",
    state,
    handlers: {
      "native_task.list": () => ({ tasks: [], count: 0 }),
      "exec.approval.list": () => ({ pending }),
      "exec.approval.approve": () => {
        pending = [];
        return approve ? approve() : { resolved: true, decision: "allow-once" };
      },
    },
  });
}

async function closeDialog() {
  const dialog = await screen.findByRole("dialog", { name: "Dewee approval" });
  fireEvent.click(within(dialog).getAllByRole("button", { name: "Close" })[0] as HTMLElement);
  expect(screen.queryByRole("dialog")).toBeNull();
}

afterEach(cleanup);

describe("safeReturnPath", () => {
  it("accepts an internal app path", () => {
    expect(safeReturnPath("/chat/room-1")).toBe("/chat/room-1");
    expect(safeReturnPath("/chat/room-1?thread=t2#m5")).toBe("/chat/room-1?thread=t2#m5");
    // Other callers, such as sign-in, may return to any safe internal path.
    expect(safeReturnPath("/apps/x/install")).toBe("/apps/x/install");
  });

  it("rejects anything that could leave the app or is malformed", () => {
    for (const value of [
      null,
      undefined,
      "",
      "chat/room-1",
      "//evil.example",
      "/chat//room",
      "/\\evil.example",
      "\\\\evil.example",
      "https://evil.example",
      "javascript:alert(1)",
      "/\t/evil.example",
      "/chat/room 1",
      "/chat\n/x",
      `/${"a".repeat(600)}`,
    ]) {
      expect(safeReturnPath(value)).toBeNull();
    }
  });
});

describe("conversationReturnPath", () => {
  it("accepts conversation routes at the depths the route table serves", () => {
    for (const value of ["/chat", "/chat/room-1", "/dm/peer-1", "/shared", "/shared/room-9", "/workbench/chat", "/compact"]) {
      expect(conversationReturnPath(value)).toBe(value);
    }
  });

  it("keeps only the keys that pick the conversation", () => {
    expect(conversationReturnPath("/dm/peer-1?thread=t2#m5")).toBe("/dm/peer-1?thread=t2");
    expect(conversationReturnPath("/chat/room-1?app=kho&thread=t2")).toBe("/chat/room-1?thread=t2");
    expect(conversationReturnPath("/compact?app=kho")).toBe("/compact");
    expect(conversationReturnPath("/chat/room-1#m5")).toBe("/chat/room-1");
  });

  it("rejects internal routes that are not conversations", () => {
    for (const value of [
      "/apps/x/install",
      "/inbox",
      "/workbench",
      "/chatty",
      "/dmx/peer",
      "/shared-files",
      "/compactor",
      "/chat/a/b",
      "/chat/",
      "/workbench/chat/s-1",
      "/compact/room-2",
      "/",
      "/apps?next=/chat",
      "/chat/../apps/x/install",
      "/chat/%2e%2e/apps/x/install",
      "/chat/.%2E/apps",
      "/chat/./room",
    ]) {
      expect(conversationReturnPath(value)).toBeNull();
    }
  });

  it("keeps rejecting unsafe values", () => {
    for (const value of [null, undefined, "", "//evil.example/chat", "https://evil.example/chat", "/chat\\x"]) {
      expect(conversationReturnPath(value)).toBeNull();
    }
  });
});

describe("inbox return to conversation", () => {
  it("offers a way back to a direct message route", async () => {
    renderReview("/dm/peer-1");
    await closeDialog();
    expect(screen.getByRole("link", { name: "Back to conversation" }).getAttribute("href")).toBe("/dm/peer-1");
  });

  it("offers a way back to the compact room view, without its panel", async () => {
    renderReview("/compact?app=kho");
    await closeDialog();
    expect(screen.getByRole("link", { name: "Back to conversation" }).getAttribute("href")).toBe("/compact");
  });

  it("offers no way back for a link the session did not open", async () => {
    const { router } = renderReview("/chat/room-1", undefined, null);
    await closeDialog();
    expect(screen.queryByRole("link", { name: "Back to conversation" })).toBeNull();
    expect(new URLSearchParams(router.state.location.search).has("from")).toBe(false);
  });

  it("falls back to the plain inbox for an internal route that is not a conversation", async () => {
    renderReview("/apps/x/install");
    const dialog = await screen.findByRole("dialog", { name: "Dewee approval" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Approve once…" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "Approve and run once" }));
    expect(await within(dialog).findByText("Approved · runs once")).toBeTruthy();
    expect(within(dialog).queryByRole("link", { name: "Back to conversation" })).toBeNull();
    await closeDialog();
    expect(screen.queryByRole("link", { name: "Back to conversation" })).toBeNull();
    expect(screen.getByRole("heading", { level: 1 })).toBeTruthy();
  });

  it("offers a way back after the review is closed", async () => {
    renderReview("/chat/room-1");
    await closeDialog();
    expect(screen.getByRole("link", { name: "Back to conversation" }).getAttribute("href")).toBe("/chat/room-1");
  });

  it("offers a way back once the review is resolved", async () => {
    renderReview("/chat/room-1");
    await screen.findByRole("dialog", { name: "Dewee approval" });
    fireEvent.click(screen.getByRole("button", { name: "Approve once…" }));
    fireEvent.click(screen.getByRole("button", { name: "Approve and run once" }));
    const dialog = screen.getByRole("dialog", { name: "Dewee approval" });
    expect(await within(dialog).findByText("Approved · runs once")).toBeTruthy();
    expect(within(dialog).getByRole("link", { name: "Back to conversation" }).getAttribute("href")).toBe("/chat/room-1");
  });

  it("shows the plain inbox when no return path is given", async () => {
    renderReview();
    await closeDialog();
    expect(screen.queryByRole("link", { name: "Back to conversation" })).toBeNull();
  });

  it("ignores an unsafe return path and shows the plain inbox", async () => {
    renderReview("//evil.example/chat");
    await closeDialog();
    expect(screen.queryByRole("link", { name: "Back to conversation" })).toBeNull();
    expect(screen.getByRole("heading", { level: 1 })).toBeTruthy();
  });
});
