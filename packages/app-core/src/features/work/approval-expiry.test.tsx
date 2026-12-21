// @vitest-environment jsdom
import { cleanup, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApprovalItem } from "../../screens/inbox/cards";
import TasksScreen from "../../screens/tasks";
import { ApprovalDialog } from "./approval-dialog";
import { type Approval, parseApproval } from "./parse";
import { renderScreen } from "./test-utils";

// 16 Dec 2026, 09:00 local time.
const NOW = new Date(2026, 11, 16, 9, 0);

/** A pending request as the server serves it, asked at 08:30 today and expiring 14 days out. */
function approval(over: Partial<Approval> = {}): Approval {
  const parsed = parseApproval({
    id: "ap-1",
    commandSummary: "Publish the price list",
    command: "publish",
    approveAllowed: true,
    status: "pending",
    createdAt: new Date(2026, 11, 16, 8, 30).getTime(),
    expiresAt: new Date(2026, 11, 30, 2, 8).getTime(),
    commandHash: "sha256:x",
  });
  if (!parsed) throw new Error("fixture did not parse");
  return { ...parsed, ...over };
}

const item = (a: Approval) => () => <ApprovalItem approval={a} onReview={() => {}} />;
const dialog = (a: Approval) => () => <ApprovalDialog approval={a} onClose={() => {}} />;

describe("approval expiry and asked-at labels", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("dates an Inbox expiry 14 days out instead of showing a bare time", () => {
    renderScreen(item(approval()), { path: "/inbox" });
    expect(screen.getByText("expires 30 Dec, 02:08")).toBeTruthy();
    expect(screen.getByText(/asked 08:30/)).toBeTruthy();
  });

  it("reads naturally in Vietnamese with a date", () => {
    renderScreen(item(approval()), { path: "/inbox", locale: "vi" });
    expect(screen.getByText("hết hạn 02:08, 30 thg 12")).toBeTruthy();
    expect(screen.getByText(/hỏi lúc 08:30/)).toBeTruthy();
  });

  it("keeps the time alone for an expiry later today", () => {
    renderScreen(item(approval({ expiresAt: new Date(2026, 11, 16, 17, 45) })), { path: "/inbox" });
    expect(screen.getByText("expires 17:45")).toBeTruthy();
  });

  it("adds the year to an expiry in another year and dates a request asked on an earlier day", () => {
    const a = approval({ createdAt: new Date(2026, 11, 15, 8, 30), expiresAt: new Date(2027, 0, 5, 2, 8) });
    renderScreen(item(a), { path: "/inbox" });
    expect(screen.getByText("expires 5 Jan 2027, 02:08")).toBeTruthy();
    expect(screen.getByText(/asked 15 Dec, 08:30/)).toBeTruthy();
  });

  it("still says expired once the expiry has passed", () => {
    renderScreen(item(approval({ expiresAt: new Date(2026, 11, 16, 8, 0) })), { path: "/inbox" });
    expect(screen.getByText("expired")).toBeTruthy();
    expect(screen.queryByText(/^expires/)).toBeNull();
  });

  it("still says expired in Vietnamese once the expiry has passed", () => {
    renderScreen(item(approval({ expiresAt: new Date(2026, 11, 16, 8, 0) })), { path: "/inbox", locale: "vi" });
    expect(screen.getByText("đã hết hạn")).toBeTruthy();
    expect(screen.queryByText(/^hết hạn/)).toBeNull();
  });

  it("dates an approval's expiry on the Tasks board", async () => {
    const wire = {
      id: "ap-1",
      commandSummary: "Publish the price list",
      command: "publish",
      approveAllowed: true,
      status: "pending",
      createdAt: new Date(2026, 11, 16, 8, 30).getTime(),
      expiresAt: new Date(2026, 11, 30, 2, 8).getTime(),
      commandHash: "sha256:x",
    };
    renderScreen(TasksScreen, {
      path: "/tasks",
      handlers: {
        "exec.approval.list": () => ({ pending: [wire] }),
        "native_task.list": () => ({ tasks: [], count: 0 }),
        "teams.list": () => ({ teams: [], count: 0 }),
      },
    });
    expect(await screen.findByText("expires 30 Dec, 02:08")).toBeTruthy();
  });

  it("dates the expiry in the approval dialog", () => {
    renderScreen(dialog(approval()), { path: "/inbox" });
    expect(screen.getByText("expires 30 Dec, 02:08")).toBeTruthy();
  });

  it("dates the expiry in the approval dialog in Vietnamese", () => {
    renderScreen(dialog(approval()), { path: "/inbox", locale: "vi" });
    expect(screen.getByText("hết hạn 02:08, 30 thg 12")).toBeTruthy();
  });
});
