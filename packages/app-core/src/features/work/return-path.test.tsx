// @vitest-environment jsdom
import { cleanup, fireEvent, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import InboxScreen from "../../screens/inbox";
import { safeReturnPath } from "./return-path";
import { renderScreen } from "./test-utils";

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

function renderReview(from?: string, approve?: () => unknown) {
  const query = from === undefined ? "" : `&from=${encodeURIComponent(from)}`;
  let pending = [APPROVAL];
  return renderScreen(InboxScreen, {
    path: `/inbox?review=apv-1${query}`,
    pattern: "/inbox",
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

describe("inbox return to conversation", () => {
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
