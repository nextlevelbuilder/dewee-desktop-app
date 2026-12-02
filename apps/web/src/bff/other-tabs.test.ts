// @vitest-environment jsdom

import { SIGN_OUT_CHANNEL } from "@dewee/app-core";
import { waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
// The cross-window sign-out rules are app-core internals; this checks them against the real web adapter.
import {
  announceSignOut,
  keepUntilSignOut,
  setSignOutAdapter,
  verifiedKey,
} from "../../../../packages/app-core/src/features/conversation/verified-key";
import { probeBff } from "./bff-runtime";
import { RECHECK_INTERVAL_MS, type TabEnvironment, watchOtherTabs } from "./other-tabs";

const ISSUER = "https://issuer.example";
type Person = { id: string; email: string; displayName: string; csrf: string };
const A: Person = { id: "u_1", email: "an@example.com", displayName: "An", csrf: "a".repeat(43) };
const B: Person = { id: "u_2", email: "binh@example.com", displayName: "Bình", csrf: "b".repeat(43) };

/** A BFF stand-in with one session per browser, which another tab can end or replace. */
function sharedSession() {
  let current: Person | null = A;
  let failing = false;
  let held: Promise<void> | null = null;
  const sessionReads: (string | null)[] = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const path = String(input);
    if (path === "/bff/session") {
      sessionReads.push(new Headers(init?.headers).get("x-dewee-account"));
      // The answer is the session as it was when the read arrived, however late it is delivered.
      const answer = failing
        ? Response.json({ error: { code: "rate_limited" } }, { status: 429 })
        : Response.json({
            signIn: "available",
            issuer: ISSUER,
            session: current ? { user: { id: current.id, email: current.email, displayName: current.displayName }, expiresAt: "" } : null,
            csrfToken: current?.csrf ?? null,
          });
      if (held) await held;
      return answer;
    }
    if (path.startsWith("/bff/api/workspaces") && current) {
      const res = Response.json({ workspaces: [{ id: "ws_1", name: "Acme", status: "active" }] });
      res.headers.set("x-dewee-account", encodeURIComponent(current.id));
      return res;
    }
    return Response.json({ error: { code: "session_ended", message: "Ended" } }, { status: 401 });
  };
  return {
    fetch,
    sessionReads,
    signInAs: (who: Person | null) => {
      current = who;
    },
    fail: (on: boolean) => {
      failing = on;
    },
    /** Holds session answers back until the returned function is called. */
    hold: () => {
      let release = () => {};
      held = new Promise((resolve) => {
        release = resolve;
      });
      return () => {
        held = null;
        release();
      };
    },
  };
}

/** A window and document whose focus, visibility and clock the test controls. */
function tabEnvironment() {
  const doc = Object.assign(new EventTarget(), { visibilityState: "hidden" as DocumentVisibilityState });
  const win = new EventTarget();
  const clock = { now: 1_000_000 };
  const env: TabEnvironment = { win, doc, now: () => clock.now };
  return {
    env,
    clock,
    show: () => {
      doc.visibilityState = "visible";
      doc.dispatchEvent(new Event("visibilitychange"));
    },
    hide: () => {
      doc.visibilityState = "hidden";
      doc.dispatchEvent(new Event("visibilitychange"));
    },
    focus: () => win.dispatchEvent(new Event("focus")),
    /** The announcement of engines without BroadcastChannel: a storage entry, removed at once. */
    storageSignOut: () => win.dispatchEvent(new StorageEvent("storage", { key: SIGN_OUT_CHANNEL, newValue: "t" })),
  };
}

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
  setSignOutAdapter(null);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** Resolves once a sign-out announcement has reached the pages listening for it. */
function announcementDelivered(): Promise<void> {
  const probe = new BroadcastChannel(SIGN_OUT_CHANNEL);
  return new Promise<void>((resolve) => {
    probe.onmessage = () => resolve();
  }).finally(async () => {
    probe.close();
    // Every listener gets the message in the same round; let the page's handler run too.
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
}

async function tab() {
  const server = sharedSession();
  const notify = vi.fn();
  const probe = await probeBff({
    fetch: server.fetch,
    nav: { assign: vi.fn(), returnPath: () => "/", reload: vi.fn() },
    timeoutMs: 2_000,
    explicitAction: () => false,
    notify,
  });
  if (probe.status !== "ready") throw new Error(`BFF probe: ${probe.status}`);
  const adapter = probe.bff.adapter;
  const session = adapter.getSession();
  if (session.status !== "signed-in") throw new Error("not signed in");
  const tabs = tabEnvironment();
  const stop = watchOtherTabs(adapter, tabs.env);
  cleanups.push(stop);
  return { server, adapter, account: session.account, tabs, notify, stop };
}

/** Another tab of this app announces that it signed `account` out. */
async function otherTabSignsOut(account: Parameters<typeof announceSignOut>[0]) {
  await announceSignOut(account);
}

describe("an idle page and the tabs around it", () => {
  it("raises the account-changed screen when another tab signs this account out and another in", async () => {
    const { server, adapter, account } = await tab();
    server.signInAs(B);
    await otherTabSignsOut(account);
    await waitFor(() => expect(adapter.stopped()).toMatchObject({ reason: "account-changed", from: { id: A.id }, to: "Bình" }));
    // Read naming this page's account, so the BFF answers without refreshing B's token.
    expect(server.sessionReads.at(-1)).toBe(A.id);
  });

  it("ends the session, and discards this account's kept work, when another tab signed it out and nobody in", async () => {
    const { server, adapter, account, notify } = await tab();
    setSignOutAdapter(adapter);
    const mine = verifiedKey(account, "room:s-1");
    const keys = new Set([mine]);
    cleanups.push(
      keepUntilSignOut({
        keys: () => keys.keys(),
        discard: (gone) => {
          for (const key of gone) keys.delete(key);
        },
      }),
    );
    server.signInAs(null);
    await otherTabSignsOut(account);
    await waitFor(() => expect(adapter.getSession().status).toBe("signed-out"));
    await waitFor(() => expect(keys.has(mine)).toBe(false));
    expect(adapter.stopped()).toBeNull();
    expect(notify).toHaveBeenCalledWith("session_ended");
  });

  it("reads the session again when the page is shown or focused, not while it is hidden", async () => {
    const { server, adapter, tabs } = await tab();
    const before = server.sessionReads.length;
    tabs.hide();
    await Promise.resolve();
    expect(server.sessionReads.length).toBe(before);

    server.signInAs(B);
    tabs.show();
    await waitFor(() => expect(adapter.stopped()).toMatchObject({ reason: "account-changed", to: "Bình" }));
  });

  it("reads the session again when the window is focused", async () => {
    const { server, adapter, tabs } = await tab();
    server.signInAs(B);
    tabs.focus();
    await waitFor(() => expect(adapter.stopped()).toMatchObject({ reason: "account-changed", to: "Bình" }));
  });

  it("reads at most once per interval for focus and visibility, so tab switching never spends the session limit", async () => {
    const { server, tabs } = await tab();
    const before = server.sessionReads.length;
    tabs.show();
    tabs.focus();
    tabs.hide();
    tabs.show();
    await waitFor(() => expect(server.sessionReads.length).toBe(before + 1));
    tabs.clock.now += RECHECK_INTERVAL_MS - 1;
    tabs.focus();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(server.sessionReads.length).toBe(before + 1);

    tabs.clock.now += 1;
    tabs.focus();
    await waitFor(() => expect(server.sessionReads.length).toBe(before + 2));
  });

  it("reads an announced sign-out at once, even right after a focus read", async () => {
    const { server, adapter, account, tabs } = await tab();
    tabs.focus();
    await waitFor(() => expect(server.sessionReads.length).toBe(2));
    server.signInAs(B);
    await otherTabSignsOut(account);
    await waitFor(() => expect(adapter.stopped()).toMatchObject({ reason: "account-changed", to: "Bình" }));
  });

  it("reads an announced sign-out once more when it arrives while a read sent before it is under way", async () => {
    const { server, adapter, account, tabs } = await tab();
    const release = server.hold();
    tabs.focus();
    await waitFor(() => expect(server.sessionReads.length).toBe(2));
    // The focus read is on its way back with A; meanwhile another tab signs A out and B in.
    server.signInAs(B);
    const delivered = announcementDelivered();
    await otherTabSignsOut(account);
    await delivered;
    release();
    // No further focus, visibility change or time: the announcement alone reads again.
    await waitFor(() => expect(adapter.stopped()).toMatchObject({ reason: "account-changed", to: "Bình" }));
    expect(server.sessionReads.length).toBe(3);
  });

  it("does the same for a sign-out announced through storage, where BroadcastChannel is missing", async () => {
    vi.stubGlobal("BroadcastChannel", undefined);
    const { server, adapter, tabs } = await tab();
    const release = server.hold();
    tabs.focus();
    await waitFor(() => expect(server.sessionReads.length).toBe(2));
    server.signInAs(B);
    tabs.storageSignOut();
    tabs.storageSignOut();
    release();
    await waitFor(() => expect(adapter.stopped()).toMatchObject({ reason: "account-changed", to: "Bình" }));
    // Announcements during one read share the one read after it.
    expect(server.sessionReads.length).toBe(3);
  });

  it("an announced sign-out does not hold back the next focus read", async () => {
    const { server, account, tabs } = await tab();
    const before = server.sessionReads.length;
    await otherTabSignsOut(account);
    await waitFor(() => expect(server.sessionReads.length).toBe(before + 1));
    await new Promise((resolve) => setTimeout(resolve, 20));
    tabs.focus();
    await waitFor(() => expect(server.sessionReads.length).toBe(before + 2));
  });

  it("reads nothing more once stopped, including a read queued for an announced sign-out", async () => {
    const { server, account, tabs, stop } = await tab();
    const release = server.hold();
    tabs.focus();
    await waitFor(() => expect(server.sessionReads.length).toBe(2));
    const delivered = announcementDelivered();
    await otherTabSignsOut(account);
    await delivered;
    stop();
    release();

    tabs.clock.now += RECHECK_INTERVAL_MS;
    tabs.focus();
    tabs.show();
    const again = announcementDelivered();
    await otherTabSignsOut(account);
    await again;
    expect(server.sessionReads.length).toBe(2);
  });

  it("makes one session read for reasons that arrive while one is under way", async () => {
    const { server, adapter } = await tab();
    const before = server.sessionReads.length;
    await Promise.all([adapter.recheckSession(), adapter.recheckSession()]);
    expect(server.sessionReads.length).toBe(before + 1);
  });

  it("changes nothing when the session cannot be read, and leaves the next request to find out", async () => {
    const { server, adapter, tabs } = await tab();
    server.fail(true);
    tabs.focus();
    await waitFor(() => expect(server.sessionReads.length).toBeGreaterThan(1));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(adapter.stopped()).toBeNull();
    expect(adapter.getSession()).toMatchObject({ status: "signed-in", account: { id: A.id } });
  });
});
