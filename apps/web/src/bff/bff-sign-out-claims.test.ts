// @vitest-environment jsdom
import type { SignedInAccount } from "@dewee/app-core";
import { waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
// The cross-window sign-out rules are app-core internals; this checks them against the real web adapter.
import {
  announceSignOut,
  keepUntilSignOut,
  setSignOutAdapter,
  signOutsSettled,
  verifiedKey,
} from "../../../../packages/app-core/src/features/conversation/verified-key";
import { probeBff } from "./bff-runtime";

const SESSION = {
  signIn: "available",
  issuer: "https://issuer.example",
  session: { user: { id: "u_1", email: "an@example.com", displayName: "An" }, expiresAt: "2026-12-31T00:00:00.000Z" },
  csrfToken: "c".repeat(43),
};
const CHANNEL = "dewee:sign-out";
const ENDED = () => Response.json({ error: { code: "session_ended", message: "Ended" } }, { status: 401 });

/** This tab: the web adapter on a same-origin BFF stand-in whose session ends on the next agents read. */
async function tab() {
  const routes: Record<string, () => Response> = {
    "GET /bff/session": () => Response.json(SESSION),
    "GET /bff/api/workspaces": () => Response.json({ workspaces: [{ id: "ws_1", name: "Acme", status: "active" }] }),
    "GET /bff/api/workspaces/ws_1/agents": ENDED,
  };
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const path = typeof input === "string" ? input : input instanceof URL ? input.pathname + input.search : input.url;
    const route = routes[`${init?.method ?? "GET"} ${path.replace(/\?fresh=1$/, "")}`];
    return route ? route() : Response.json({ error: { code: "not_found", message: "Not found" } }, { status: 404 });
  };
  const notify = vi.fn();
  const nav = { assign: vi.fn<(url: string) => void>(), returnPath: () => "/chat", reload: vi.fn() };
  const probe = await probeBff({ fetch, nav, timeoutMs: 2_500, explicitAction: () => false, notify });
  if (probe.status !== "ready") throw new Error(`BFF probe: ${probe.status}`);
  const { adapter, parts } = probe.bff;
  const session = adapter.getSession();
  if (session.status !== "signed-in") throw new Error("not signed in");
  /** The session ends on its own: the BFF answers 401 to a request. */
  const endSession = () => parts.transport.request("agents.list").catch(() => undefined);
  return { adapter, account: session.account, notify, endSession };
}

/** Unsent work held in this tab for `account` and for someone else. */
function held(account: SignedInAccount) {
  const mine = verifiedKey(account, "room:s-1");
  const theirs = verifiedKey({ ...account, id: "u_2", user: { id: "u_2", name: "Bao" } }, "room:s-1");
  const keys = new Set([mine, theirs]);
  cleanups.push(
    keepUntilSignOut({
      keys: () => keys.keys(),
      discard: (gone) => {
        for (const key of gone) keys.delete(key);
      },
    }),
  );
  return { keys, mine, theirs };
}

/** The sign-out claim another tab sends for `account`. */
async function claimFor(account: SignedInAccount): Promise<unknown> {
  const heard: unknown[] = [];
  const listener = new BroadcastChannel(CHANNEL);
  listener.onmessage = (e) => heard.push(e.data);
  cleanups.push(() => listener.close());
  await announceSignOut(account);
  await waitFor(() => expect(heard).toHaveLength(1));
  return heard[0];
}

let cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups) c();
  cleanups = [];
  setSignOutAdapter(null);
  vi.restoreAllMocks();
});

describe("web: a sign-out in another tab and this tab's shared session", () => {
  it("discards this tab's unsent work when its session ends after a claim for the same account", async () => {
    const { adapter, account, endSession } = await tab();
    const claim = await claimFor(account);
    setSignOutAdapter(adapter);
    const work = held(account);
    const otherTab = new BroadcastChannel(CHANNEL);
    cleanups.push(() => otherTab.close());

    const checked = vi.spyOn(adapter, "getSession");
    otherTab.postMessage(claim);
    // Still signed in here: the claim alone discards nothing.
    await waitFor(() => expect(checked).toHaveBeenCalled());
    await signOutsSettled();
    expect(work.keys.has(work.mine)).toBe(true);

    // The shared cookie is gone, so this tab's next request finds the session ended.
    await endSession();
    expect(adapter.getSession().status).toBe("signed-out");
    await waitFor(() => expect(work.keys.has(work.mine)).toBe(false));
    expect(work.keys.has(work.theirs)).toBe(true);
  });

  it("discards this tab's unsent work when a claim for the same account arrives after its session ended", async () => {
    const { adapter, account, endSession } = await tab();
    const claim = await claimFor(account);
    setSignOutAdapter(adapter);
    const work = held(account);
    const otherTab = new BroadcastChannel(CHANNEL);
    cleanups.push(() => otherTab.close());

    // The session ends first, with no claim heard: an expiry, so the work is kept.
    await endSession();
    await signOutsSettled();
    expect(work.keys.has(work.mine)).toBe(true);

    // The other tab's sign-out of this account then arrives, and this tab's adapter already lists no account.
    otherTab.postMessage(claim);
    await waitFor(() => expect(work.keys.has(work.mine)).toBe(false));
    expect(work.keys.has(work.theirs)).toBe(true);
  });

  it("keeps this tab's unsent work when its session ends with no claim heard, and asks to sign in again", async () => {
    const { adapter, account, notify, endSession } = await tab();
    setSignOutAdapter(adapter);
    const work = held(account);

    await endSession();
    await signOutsSettled();

    expect(adapter.getSession().status).toBe("signed-out");
    expect([...work.keys]).toEqual([work.mine, work.theirs]);
    // The web app holds one session, so it lists no account to switch back to; it asks to sign in again.
    expect(notify).toHaveBeenCalledExactlyOnceWith("session_ended");
    expect(await adapter.listAccounts()).toEqual([]);
  });
});
