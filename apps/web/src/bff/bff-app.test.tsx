// @vitest-environment jsdom
import { App, createRouter, endAccountOnDevice, type Runtime, SIGN_OUT_CHANNEL, SignInAdapterProvider, useSession } from "@dewee/app-core";
import { createPreferences, memoryStorage } from "@dewee/core";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { bffApp } from "./bff-app";
import { probeBff } from "./bff-runtime";
import { RECHECK_INTERVAL_MS, type TabEnvironment } from "./other-tabs";

beforeAll(() => {
  // jsdom has no matchMedia; the shell reads it for the theme and narrow layouts.
  window.matchMedia = ((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

type Person = { id: string; email: string; displayName: string; csrf: string };
const LAN: Person = { id: "u_1", email: "lan@example.com", displayName: "Lan Nguyen", csrf: "a".repeat(43) };
const BINH: Person = { id: "u_2", email: "binh@example.com", displayName: "Bình", csrf: "b".repeat(43) };

/** A BFF stand-in whose signed-in account another tab can replace, and the page's runtime. */
async function signedIn() {
  const server = { current: LAN };
  const fetch: typeof globalThis.fetch = async (input) => {
    const p = String(input);
    const { current } = server;
    const named = (res: Response) => {
      res.headers.set("x-dewee-account", encodeURIComponent(current.id));
      return res;
    };
    if (p === "/bff/session")
      return Response.json({
        signIn: "available",
        issuer: "https://issuer.example",
        session: { user: { id: current.id, email: current.email, displayName: current.displayName }, expiresAt: "" },
        csrfToken: current.csrf,
      });
    if (p.startsWith("/bff/api/workspaces?") || p === "/bff/api/workspaces")
      return named(Response.json({ workspaces: [{ id: "ws_1", name: "Acme Corp", status: "active" }] }));
    if (p === "/bff/api/workspaces/ws_1/capabilities") return named(Response.json({ features: { chat: { state: "on" } } }));
    if (p === "/bff/api/workspaces/ws_1/agents")
      return named(Response.json({ agents: [{ key: "ledger", name: "Ledger Agent", status: "active" }] }));
    return named(Response.json({ sessions: [] }));
  };
  const probe = await probeBff({ fetch, nav: { assign: vi.fn(), returnPath: () => "/", reload: vi.fn() }, timeoutMs: 1_000 });
  if (probe.status !== "ready") throw new Error("probe");
  const runtime: Runtime = {
    platform: "web",
    demo: false,
    ...probe.bff.parts,
    preferences: createPreferences(memoryStorage(), "en"),
    openExternal: () => {},
  };
  return { server, bff: probe.bff, runtime };
}

/** A window and document whose focus, visibility and clock the test controls, and which report their listeners. */
function tabEnvironment() {
  const doc = Object.assign(new EventTarget(), { visibilityState: "hidden" as DocumentVisibilityState });
  const win = new EventTarget();
  const clock = { now: 1_000_000 };
  const live = new Set<string>();
  for (const [name, target] of [
    ["win", win],
    ["doc", doc],
  ] as const) {
    const add = target.addEventListener.bind(target);
    const remove = target.removeEventListener.bind(target);
    const ids = new Map<EventListenerOrEventListenerObject, number>();
    const id = (l: EventListenerOrEventListenerObject) => ids.get(l) ?? ids.set(l, ids.size).get(l);
    vi.spyOn(target, "addEventListener").mockImplementation((type, listener, options) => {
      if (listener) live.add(`${name}:${type}:${id(listener)}`);
      add(type, listener, options);
    });
    vi.spyOn(target, "removeEventListener").mockImplementation((type, listener, options) => {
      if (listener) live.delete(`${name}:${type}:${id(listener)}`);
      remove(type, listener, options);
    });
  }
  const env: TabEnvironment = { win, doc, now: () => clock.now };
  return {
    env,
    /** The listeners added and not removed, as `target:type:listener`. */
    live,
    show: () =>
      act(() => {
        doc.visibilityState = "visible";
        doc.dispatchEvent(new Event("visibilitychange"));
      }),
    /**
     * Every reason the watch reads for, one after another: the page shown, a due focus, and
     * another tab announcing a sign-out. Each read settles before the next reason.
     */
    async everyReason() {
      const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 30)));
      clock.now += RECHECK_INTERVAL_MS;
      act(() => {
        doc.visibilityState = "hidden";
        doc.dispatchEvent(new Event("visibilitychange"));
        doc.visibilityState = "visible";
        doc.dispatchEvent(new Event("visibilitychange"));
      });
      await settle();
      clock.now += RECHECK_INTERVAL_MS;
      act(() => {
        win.dispatchEvent(new Event("focus"));
      });
      await settle();
      const other = new BroadcastChannel(SIGN_OUT_CHANNEL);
      other.postMessage("signed-out");
      other.close();
      await settle();
    },
  };
}

describe("the web app as the entry point mounts it", () => {
  it("ends the previous account on the device when an idle tab is shown again after another tab replaced it", async () => {
    const { server, bff, runtime } = await signedIn();
    const tabs = tabEnvironment();
    const endAccount = vi.fn(endAccountOnDevice);
    const recheck = vi.spyOn(bff.adapter, "recheckSession");
    window.history.pushState(null, "", "/agents");
    render(
      <StrictMode>
        {bffApp(
          bff,
          <SignInAdapterProvider adapter={bff.adapter}>
            <App runtime={runtime} router={createRouter("browser")} />
          </SignInAdapterProvider>,
          { useLocale: () => "en", endAccount, tabs: tabs.env },
        )}
      </StrictMode>,
    );
    expect(await screen.findByText("Ledger Agent", undefined, { timeout: 5_000 })).toBeTruthy();
    // The shell's workspace menu lists the account's workspaces through the bridge.
    await waitFor(() => expect(useSession.getState().workspaces.map((w) => w.name)).toEqual(["Acme Corp"]));
    // One watch, whatever React's development double run did.
    expect([...tabs.live].map((l) => l.split(":").slice(0, 2).join(":")).sort()).toEqual(["doc:visibilitychange", "win:focus"]);

    // Another tab signs Lan out and Bình in while this tab is in the background; then it is shown.
    server.current = BINH;
    tabs.show();

    await waitFor(() =>
      expect(screen.getByRole("heading", { level: 1, name: "You're now signed in as Bình in another tab" })).toBeTruthy(),
    );
    expect(document.body.textContent).not.toMatch(/Lan|Acme|Ledger/);
    expect(endAccount).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: "u_1" }));
    // The bridge stopped first, so nothing of the account was published to the shell again.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(useSession.getState()).toMatchObject({ user: null, workspace: null, workspaces: [] });

    // The watch stopped with the account: its listeners are gone, and nothing asks to read again.
    expect(tabs.live.size).toBe(0);
    recheck.mockClear();
    await tabs.everyReason();
    expect(recheck).not.toHaveBeenCalled();
  }, 15_000);

  it("never starts watching when the account ended before the app mounted", async () => {
    const { server, bff } = await signedIn();
    // Another tab replaced the account between the start-up read and the first render.
    server.current = BINH;
    await bff.adapter.recheckSession();
    expect(bff.adapter.stopped()).toMatchObject({ reason: "account-changed", to: "Bình" });
    const tabs = tabEnvironment();
    const recheck = vi.spyOn(bff.adapter, "recheckSession");
    const endAccount = vi.fn();
    render(<StrictMode>{bffApp(bff, <p>the app</p>, { useLocale: () => "en", endAccount, tabs: tabs.env })}</StrictMode>);

    expect(screen.getByRole("heading", { level: 1, name: "You're now signed in as Bình in another tab" })).toBeTruthy();
    expect(endAccount).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: "u_1" }));
    // The account ended in the first effects, before the watch's; it is not started after that.
    expect(tabs.live.size).toBe(0);
    await tabs.everyReason();
    expect(recheck).not.toHaveBeenCalled();
  });

  it("stops watching other tabs when the app is unmounted", async () => {
    const { bff } = await signedIn();
    const tabs = tabEnvironment();
    const recheck = vi.spyOn(bff.adapter, "recheckSession");
    const view = render(<StrictMode>{bffApp(bff, <p>the app</p>, { useLocale: () => "en", tabs: tabs.env })}</StrictMode>);

    // While mounted, every reason reads.
    await tabs.everyReason();
    expect(recheck).toHaveBeenCalledTimes(3);
    expect(tabs.live.size).toBe(2);

    view.unmount();
    expect(tabs.live.size).toBe(0);
    recheck.mockClear();
    await tabs.everyReason();
    expect(recheck).not.toHaveBeenCalled();
  });
});
