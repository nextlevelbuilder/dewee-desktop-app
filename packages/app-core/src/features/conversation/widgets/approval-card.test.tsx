// @vitest-environment jsdom
import {
  type Availability,
  createCapabilities,
  createFixtureTransport,
  createPreferences,
  type FixtureHandler,
  memoryStorage,
  type RequestOptions,
  RpcError,
} from "@dewee/core";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RuntimeProvider } from "../../../runtime";
import { useSession } from "../../../shell/session";
import { useApprovals } from "../../work/hooks";
import { reviewLinkState } from "../../work/return-path";
import { scopeOf } from "../scope";
import type { ApprovalWidgetData } from "../types";
import { ApprovalCard } from "./approval-card";

/** Shows the current entry's history state, to check what a followed link carries. */
function LocationState() {
  return <output data-testid="location-state">{JSON.stringify(useLocation().state)}</output>;
}

/** Stands in for the Inbox: it reads the approvals through the work lane's hook. */
function InboxCount() {
  const q = useApprovals(true);
  return <output>{q.data ? `inbox:${q.data.length}` : "inbox:-"}</output>;
}

function renderCard(
  data: Omit<ApprovalWidgetData, "kind">,
  handlers: Record<string, FixtureHandler>,
  approvals: Availability = "live",
  withInbox = false,
  { demo = false, locale = "en" }: { demo?: boolean; locale?: "en" | "vi" } = {},
) {
  useSession.getState().setSession({ id: "me-1", name: "Duy" }, { id: "ws-1", name: "Shop" });
  return render(
    <RuntimeProvider
      runtime={{
        platform: "web",
        demo,
        transport: createFixtureTransport(handlers),
        capabilities: createCapabilities({ approvals }),
        preferences: createPreferences(memoryStorage(), locale),
        openExternal: () => {},
      }}
    >
      <MemoryRouter initialEntries={["/chat/s-1?app=kho"]}>
        <ApprovalCard data={{ kind: "approval", ...data }} />
        {withInbox && <InboxCount />}
        <LocationState />
      </MemoryRouter>
    </RuntimeProvider>,
  );
}

// The shared approvals query retries a failure once after about a second.
const SLOW = { timeout: 4_000 };

describe("live approval card", () => {
  afterEach(cleanup);

  it("shows the server's record, not message fields, and links to Inbox with the way back", async () => {
    renderCard(
      // Message fields that must not be trusted for a live request.
      { approvalId: "ap-1", action: "Wire 1,000,000 USD", deciderId: "me-1", amount: 1, currency: "USD" },
      {
        "exec.approval.list": () => ({ pending: [{ id: "ap-1", commandSummary: "Send supplier quote", expiresAt: Date.now() + 60_000 }] }),
      },
    );
    expect(await screen.findByText("Send supplier quote")).toBeTruthy();
    expect(screen.queryByText(/Wire 1,000,000 USD/)).toBeNull();
    expect(screen.queryByRole("button", { name: /Approve/ })).toBeNull();
    const link = screen.getByRole("link", { name: "Review in Inbox" });
    expect(link.getAttribute("href")).toBe(`/inbox?review=ap-1&from=${encodeURIComponent("/chat/s-1?app=kho")}`);
  });

  it("marks the Inbox link with the session that opened it", async () => {
    renderCard(
      { approvalId: "ap-1" },
      {
        "exec.approval.list": () => ({ pending: [{ id: "ap-1", commandSummary: "Send supplier quote", expiresAt: Date.now() + 60_000 }] }),
      },
    );
    await screen.findByText("Send supplier quote");
    fireEvent.click(screen.getByRole("link", { name: "Review in Inbox" }));
    const opener = scopeOf({ user: { id: "me-1", name: "Duy" }, workspace: { id: "ws-1", name: "Shop" } });
    expect(JSON.parse(screen.getByTestId("location-state").textContent ?? "null")).toEqual(reviewLinkState(opener));
  });

  it("dates an expiry that is not today", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2026, 11, 16, 9, 0));
    try {
      const expiresAt = new Date(2026, 11, 30, 2, 8).getTime();
      renderCard(
        { approvalId: "ap-1" },
        { "exec.approval.list": () => ({ pending: [{ id: "ap-1", commandSummary: "Publish", expiresAt }] }) },
      );
      expect(await screen.findByText(/· 30 Dec, 02:08$/)).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("dates an expiry that is not today in Vietnamese", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2026, 11, 16, 9, 0));
    try {
      const expiresAt = new Date(2027, 0, 5, 2, 8).getTime();
      renderCard(
        { approvalId: "ap-1" },
        { "exec.approval.list": () => ({ pending: [{ id: "ap-1", commandSummary: "Publish", expiresAt }] }) },
        "live",
        false,
        { locale: "vi" },
      );
      expect(await screen.findByText(/· 02:08, 5 thg 1, 2027$/)).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("dates the demo sample's expiry when it is not today", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2026, 11, 16, 9, 0));
    try {
      const expiresAt = new Date(2026, 11, 30, 2, 8).getTime();
      renderCard({ action: "Send quote", deciderId: "me-1", expiresAt }, {}, "live", false, { demo: true });
      expect(screen.getByText("30 Dec, 02:08")).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("says the request is no longer pending when the server does not list it", async () => {
    renderCard({ approvalId: "ap-9" }, { "exec.approval.list": () => ({ pending: [] }) });
    expect(await screen.findByText("No longer pending. Check Inbox for what happened.")).toBeTruthy();
  });

  it("does not offer a re-check when access is denied or the list is unreadable", async () => {
    renderCard(
      { approvalId: "ap-1" },
      {
        "exec.approval.list": () => {
          throw new RpcError({ code: "PERMISSION_DENIED", message: "no" });
        },
      },
    );
    expect(await screen.findByText("Couldn't check this request.", undefined, SLOW)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Check again" })).toBeNull();
    cleanup();

    renderCard({ approvalId: "ap-1" }, { "exec.approval.list": () => ({ data: [] }) });
    expect(await screen.findByText("Couldn't check this request.", undefined, SLOW)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Check again" })).toBeNull();
  }, 10_000);

  it("offers a re-check after a transient failure", async () => {
    renderCard(
      { approvalId: "ap-1" },
      {
        "exec.approval.list": () => {
          throw new Error("socket closed");
        },
      },
    );
    expect(await screen.findByRole("button", { name: "Check again" }, SLOW)).toBeTruthy();
  }, 10_000);

  it("asks for a fresh answer when a person checks again", async () => {
    const list = vi.fn((_params: unknown, _emit: unknown, options?: RequestOptions) => {
      if (list.mock.calls.length <= 2) throw new Error("socket closed");
      return { pending: [], fresh: options?.fresh === true };
    });
    renderCard({ approvalId: "ap-1" }, { "exec.approval.list": list });
    fireEvent.click(await screen.findByRole("button", { name: "Check again" }, SLOW));
    await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(3));
    expect(list.mock.calls[2]?.[2]).toMatchObject({ fresh: true });
    // The automatic first read and its retry are not fresh.
    expect(list.mock.calls[0]?.[2]?.fresh).toBeUndefined();
  }, 10_000);

  for (const code of ["INTERNAL", "UNAVAILABLE"]) {
    it(`offers a re-check after an unflagged ${code}, once its one automatic retry also failed`, async () => {
      const list = vi.fn(() => {
        throw new RpcError({ code, message: "down" });
      });
      renderCard({ approvalId: "ap-1" }, { "exec.approval.list": list });
      const check = await screen.findByRole("button", { name: "Check again" }, SLOW);
      expect(list).toHaveBeenCalledTimes(2);
      fireEvent.click(check);
      await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(3));
    }, 10_000);
  }

  it("reads the same approvals query as the Inbox instead of fetching separately", async () => {
    const list = vi.fn(() => ({ pending: [{ id: "ap-1", commandSummary: "Send supplier quote" }] }));
    renderCard({ approvalId: "ap-1" }, { "exec.approval.list": list }, "live", true);
    expect(await screen.findByText("Send supplier quote")).toBeTruthy();
    expect(screen.getByText("inbox:1")).toBeTruthy();
    expect(list).toHaveBeenCalledTimes(1);
  });

  it("never renders the demo decision buttons in a live build", async () => {
    renderCard({ action: "Send quote", deciderId: "me-1" }, {});
    expect(await screen.findByText("This request can't be shown here. Open Inbox to review it.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Approve/ })).toBeNull();
  });

  it("neither queries nor links to review while approvals are gated or flagged off", () => {
    for (const off of ["gated", "dark"] as const) {
      const list = vi.fn(() => ({ pending: [] }));
      renderCard({ approvalId: "ap-1" }, { "exec.approval.list": list }, off);
      expect(screen.getByText("Approvals aren't available on this server.")).toBeTruthy();
      expect(screen.queryByRole("link", { name: "Review in Inbox" })).toBeNull();
      expect(list).not.toHaveBeenCalled();
      cleanup();
    }
  });
});
