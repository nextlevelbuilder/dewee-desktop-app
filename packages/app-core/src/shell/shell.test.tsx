// @vitest-environment jsdom

import {
  type CapabilityMap,
  createCapabilities,
  createFixtureTransport,
  createPreferences,
  createServerCapabilities,
  createSignedOutTransport,
  memoryStorage,
  RpcError,
  type Transport,
} from "@dewee/core";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { type ComponentType, lazy, type ReactNode, Suspense } from "react";
import { createMemoryRouter, Link, Outlet, RouterProvider } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import tokensCss from "../../../ui/src/tokens.css?raw";
import { App, buildRoutes, Gate } from "../app";
import { Composer } from "../features/conversation/composer";
import { peekDraft } from "../features/conversation/drafts";
import { discardUnsettled, recordUnsettled, unsettledCount } from "../features/conversation/unsettled";
import { announceSignOut, keepUntilSignOut, SIGN_OUT_CHECK_MS, verifiedKey } from "../features/conversation/verified-key";
import { SessionScoped } from "../features/start/session-observer";
import { type SignInAdapter, SignInAdapterProvider } from "../features/start/sign-in-adapter";
import { createFakeAdapter, createTestRuntime, renderScreen, TEST_ACCOUNT } from "../features/start/test-runtime.test-utils";
import { ROUTES } from "../routes";
import { type Runtime, RuntimeProvider } from "../runtime";
import { SIGN_OUT_TIMEOUT_MS, signOutHere } from "./account-menu";
import { AppShell } from "./app-shell";
import { LOAD_TIMEOUT_MS, useAppStatus } from "./app-status";
import { controlStarted, useDeviceControl } from "./device-control";
import { loadDockPins, pinKey, saveDockPins } from "./dock-persistence";
import { useDock } from "./mini-app-dock";
import { NO_PWA, type PwaHost, type PwaSnapshot, useUpdatePostponed } from "./pwa";
import { useSession, WorkspaceSwitchRefused } from "./session";
import { RouteError, UnsupportedVersion } from "./system-states";

function runtime(caps: CapabilityMap, transport: Transport = createFixtureTransport({}), extra: Partial<Runtime> = {}): Runtime {
  return {
    platform: "web",
    demo: true,
    transport,
    capabilities: createCapabilities(caps),
    preferences: createPreferences(memoryStorage(), "en"),
    openExternal: () => {},
    ...extra,
  };
}

function renderAt(rt: Runtime, element: ReactNode, extraRoutes: { path: string; element: ReactNode }[] = []) {
  const router = createMemoryRouter(
    [
      { path: "/", element },
      { path: "/login", element: <p>login page</p> },
      { path: "/settings", element: <p>settings page</p> },
      ...extraRoutes,
    ],
    { initialEntries: ["/"] },
  );
  render(
    <RuntimeProvider runtime={rt}>
      <RouterProvider router={router} />
    </RuntimeProvider>,
  );
  return router;
}

/** Lets pending promise chains (a switch answer, a stop) run to completion. */
const settled = () => new Promise<void>((r) => setTimeout(r, 0));

const stub = (text: string) => lazy(async () => ({ default: (() => <p>{text}</p>) as ComponentType }));

beforeEach(() => {
  useSession.setState({
    server: null,
    user: { id: "u1", name: "Duy" },
    workspace: { id: "w1", name: "Nhà Sách Mây", region: "sg-1" },
    workspaces: [{ id: "w1", name: "Nhà Sách Mây", region: "sg-1" }],
    workspacesListed: false,
    switchingTo: null,
    switchFailed: null,
    workspaceUnconfirmed: false,
    lateSwitch: null,
    signingOut: false,
    signOutFailed: null,
    switcher: null,
    inboxCount: 3,
  });
  useAppStatus.setState({ unsupported: null, rateLimit: null, degraded: {}, lastSuccess: {}, boot: "ready" });
  useUpdatePostponed.setState({ postponed: false });
  useDeviceControl.setState({ session: null, stopping: false, redacted: false, outcome: null });
  useDock.setState({ apps: [], activeId: null, installed: null });
  window.localStorage.clear();
});
afterEach(cleanup);

describe("Gate", () => {
  const route = { feature: "workbench" as const, component: stub("screen body") };
  const gate = (rt: Runtime) =>
    renderAt(
      rt,
      <Suspense fallback={null}>
        <Gate route={route} />
      </Suspense>,
    );

  it("explains a gated feature as server-unavailable when connected", async () => {
    gate(runtime({ workbench: "gated" }));
    expect(await screen.findByText("Not available on this server")).toBeTruthy();
    expect(screen.queryByText("screen body")).toBeNull();
  });

  it.each(["/workbench/chat", "/review/:runId?"])("keeps %s gated while the Workbench lists real DevBoxes", async (path) => {
    const board = ROUTES.find((r) => r.path === path)!;
    renderAt(
      runtime({ workbench: "live", "workbench-session": "gated" }),
      <Suspense fallback={null}>
        <Gate route={board} />
      </Suspense>,
    );
    expect(await screen.findByText("Not available on this server")).toBeTruthy();
    expect(document.querySelector("main")).toBeNull();
  });

  it("explains a gated feature as sign-in unavailable in a signed-out build", async () => {
    gate(runtime({}, createSignedOutTransport("web")));
    expect(await screen.findByText("Sign-in isn't available yet")).toBeTruthy();
  });

  it("asks a signed-out person to sign in where the build can", async () => {
    const { adapter } = createFakeAdapter();
    const router = createMemoryRouter(
      [
        {
          path: "/agents",
          element: (
            <Suspense fallback={null}>
              <Gate route={route} />
            </Suspense>
          ),
        },
        { path: "/login", element: <p>login page</p> },
      ],
      { initialEntries: ["/agents?tab=all"] },
    );
    render(
      <RuntimeProvider runtime={runtime({}, createSignedOutTransport("web"))}>
        <SignInAdapterProvider adapter={adapter}>
          <RouterProvider router={router} />
        </SignInAdapterProvider>
      </RuntimeProvider>,
    );
    expect(await screen.findByText("Sign in to see this")).toBeTruthy();
    expect(screen.queryByText("Sign-in isn't available yet")).toBeNull();
    // Both sign-in actions on an unavailable page are the page's one primary action.
    expect(screen.getByRole("link", { name: "Sign in" }).className).toBe("btn-p");
    fireEvent.click(screen.getByRole("link", { name: "Sign in" }));
    expect(router.state.location.pathname).toBe("/login");
    expect(router.state.location.state).toEqual({ from: "/agents?tab=all" });
  });

  it("frames a dark feature with an off-in-this-build banner", async () => {
    gate(runtime({ workbench: "dark" }));
    expect(await screen.findByText("screen body")).toBeTruthy();
    expect(screen.getByRole("note").textContent).toContain("Turned off for this build");
  });

  /** A map read from a server whose answers the test gives, as both hosts build it. */
  function serverMap() {
    const answers: Array<{ resolve(v: unknown): void; reject(e: unknown): void }> = [];
    const caps = createServerCapabilities({
      scope: () => "u1|w1",
      read: () => new Promise((resolve, reject) => answers.push({ resolve, reject })),
    });
    caps.sync();
    const answer = (state: string) => act(async () => answers.at(-1)?.resolve({ features: { chat: { state } } }));
    return { caps, answers, answer };
  }
  const chatRoute = { feature: "chat" as const, component: stub("chat body") };
  const chatGate = (rt: Runtime) =>
    renderAt(
      rt,
      <Suspense fallback={null}>
        <Gate route={chatRoute} />
      </Suspense>,
    );

  it("shows a skeleton while the server's read is out, then the screen once it says on", async () => {
    const { caps, answer } = serverMap();
    chatGate({ ...runtime({}), demo: false, capabilities: caps });
    expect(screen.getByText("Loading…")).toBeTruthy();
    expect(screen.queryByText("chat body")).toBeNull();
    await answer("on");
    expect(await screen.findByText("chat body")).toBeTruthy();
  });

  it.each([
    ["off", "Turned off on this server"],
    ["forbidden", "Not included in your role"],
    ["unsupported", "Not available on this server"],
    // A state this client does not know is shown neutrally, never as switched off.
    ["paused", "Not available on this server"],
  ])("explains a feature the server reports %s", async (state, title) => {
    const { caps, answer } = serverMap();
    chatGate({ ...runtime({}), demo: false, capabilities: caps });
    await answer(state);
    expect(await screen.findByText(title)).toBeTruthy();
    expect(screen.queryByText("chat body")).toBeNull();
  });

  it("offers to sign in again when the sign-in does not cover the feature", async () => {
    const { caps, answer } = serverMap();
    const router = chatGate({ ...runtime({}), demo: false, capabilities: caps });
    await answer("scope_required");
    expect(await screen.findByText("Your sign-in doesn't include this")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Sign in again" }).className).toBe("btn-p");
    fireEvent.click(await screen.findByRole("link", { name: "Sign in again" }));
    expect(router.state.location.pathname).toBe("/login");
  });

  it("says a member the server no longer finds has no access, never showing the screen", async () => {
    const { caps, answers } = serverMap();
    chatGate({ ...runtime({}), demo: false, capabilities: caps });
    const lost = new RpcError({ code: "NOT_FOUND", message: "", details: { relayCode: "not_found" } });
    await act(async () => answers[0]?.reject(lost));
    expect(await screen.findByText("No access to this workspace")).toBeTruthy();
    expect(screen.queryByText("chat body")).toBeNull();
  });

  it("keeps a failed read unavailable, never enabled, and reads again on Try again", async () => {
    const { caps, answers, answer } = serverMap();
    chatGate({ ...runtime({}), demo: false, capabilities: caps });
    await act(async () => answers[0]?.reject(new TypeError("offline")));
    expect(await screen.findByText("Couldn't check what this server offers")).toBeTruthy();
    expect(screen.queryByText("chat body")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(answers).toHaveLength(2);
    expect(screen.getByText("Loading…")).toBeTruthy();
    await answer("on");
    expect(await screen.findByText("chat body")).toBeTruthy();
  });

  it("renders demo and live features without a frame", async () => {
    gate(runtime({ workbench: "demo" }));
    expect(await screen.findByText("screen body")).toBeTruthy();
    expect(screen.queryByRole("note")).toBeNull();
    cleanup();
    gate(runtime({ workbench: "live" }));
    expect(await screen.findByText("screen body")).toBeTruthy();
    expect(screen.queryByRole("note")).toBeNull();
  });
});

function shell(rt: Runtime) {
  return renderAt(
    rt,
    <AppShell>
      <Outlet />
      <p>workspace content</p>
    </AppShell>,
  );
}

describe("AppShell navigation", () => {
  it("hides gated rail items, marks dark ones and announces the inbox count", () => {
    shell(runtime({ chat: "demo", inbox: "demo", workbench: "dark" }));
    const rail = screen.getByRole("navigation", { name: "Main navigation" });
    const links = Array.from(rail.querySelectorAll("a")).map((a) => a.getAttribute("aria-label"));
    expect(links).toEqual(["Home", "Chat", "Inbox, 3 unread", "Workbench, off in this build", "Settings"]);
    expect(screen.getByRole("navigation", { name: "Quick navigation" })).toBeTruthy();
  });

  it("follows the server's capability read in the rail", async () => {
    let answer: (v: unknown) => void = () => {};
    const caps = createServerCapabilities({ scope: () => "u1|w1", read: () => new Promise((resolve) => (answer = resolve)) });
    caps.sync();
    shell({ ...runtime({}), capabilities: caps });
    const rail = screen.getByRole("navigation", { name: "Main navigation" });
    const labels = () => Array.from(rail.querySelectorAll("a")).map((a) => a.getAttribute("aria-label"));
    expect(labels()).not.toContain("Chat");
    await act(async () => answer({ features: { chat: { state: "on" } } }));
    expect(labels()).toContain("Chat");
  });

  it.each([
    ["scope_required", ["Inbox, sign in again to use", "Tasks, sign in again to use"]],
    ["unsupported", []],
    ["on", ["Inbox", "Tasks"]],
  ])("keeps the work entries in the rail by the work read (%s)", async (state, expected) => {
    useSession.setState({ inboxCount: 0 });
    let answer: (v: unknown) => void = () => {};
    const caps = createServerCapabilities({ scope: () => "u1|w1", read: () => new Promise((resolve) => (answer = resolve)) });
    caps.sync();
    shell({ ...runtime({}), capabilities: caps });
    const rail = screen.getByRole("navigation", { name: "Main navigation" });
    const work = () =>
      Array.from(rail.querySelectorAll("a"))
        .filter((a) => a.getAttribute("href") === "/inbox" || a.getAttribute("href") === "/tasks")
        .map((a) => a.getAttribute("aria-label"));
    await act(async () => answer({ features: { chat: { state: "on" }, work: { state } } }));
    expect(work()).toEqual(expected);
  });

  it("marks a sign-in-again entry apart from an off one, in the rail and the bottom bar", async () => {
    useSession.setState({ inboxCount: 0 });
    let answer: (v: unknown) => void = () => {};
    const caps = createServerCapabilities({ scope: () => "u1|w1", read: () => new Promise((resolve) => (answer = resolve)) });
    caps.sync();
    // Workbench ships dark in this runtime, so the rail carries both states side by side.
    shell({ ...runtime({ workbench: "dark" }), capabilities: { ...caps, get: (f) => (f === "workbench" ? "dark" : caps.get(f)) } });
    await act(async () => answer({ features: { chat: { state: "on" }, work: { state: "scope_required" } } }));
    const link = (nav: string, href: string) =>
      screen.getByRole("navigation", { name: nav }).querySelector<HTMLAnchorElement>(`a[href="${href}"]`)!;
    const off = link("Main navigation", "/workbench");
    expect(off.classList.contains("off")).toBe(true);
    expect(off.querySelector(".off-mark")).toBeTruthy();
    expect(off.querySelector(".reauth-mark")).toBeNull();
    for (const nav of ["Main navigation", "Quick navigation"]) {
      const inbox = link(nav, "/inbox");
      expect(inbox.classList.contains("reauth")).toBe(true);
      expect(inbox.classList.contains("off")).toBe(false);
      expect(inbox.querySelector(".reauth-mark")).toBeTruthy();
      expect(inbox.querySelector(".off-mark")).toBeNull();
      // The status reaches sighted users as a tooltip too, not only the accessible name.
      expect(inbox.getAttribute("title")).toBe("Inbox, sign in again to use");
    }
  });

  it("leads a work entry without its scope to the explanation and Sign in again", async () => {
    let answer: (v: unknown) => void = () => {};
    const caps = createServerCapabilities({ scope: () => "u1|w1", read: () => new Promise((resolve) => (answer = resolve)) });
    caps.sync();
    const router = renderAt(
      { ...runtime({}), demo: false, capabilities: caps },
      <Suspense fallback={null}>
        <Gate route={{ feature: "inbox", component: stub("inbox body") }} />
      </Suspense>,
    );
    await act(async () => answer({ features: { chat: { state: "on" }, work: { state: "scope_required" } } }));
    expect(await screen.findByText("Your sign-in doesn't include this")).toBeTruthy();
    expect(screen.queryByText("inbox body")).toBeNull();
    fireEvent.click(screen.getByRole("link", { name: "Sign in again" }));
    expect(router.state.location.pathname).toBe("/login");
    expect(router.state.location.state).toEqual({ from: "/" });
  });

  it("shows the demo transport as not connected", () => {
    shell(runtime({}));
    expect(screen.getByText("Demo, not connected")).toBeTruthy();
    expect(screen.queryByText("Connected")).toBeNull();
  });

  // Narrow top bars hide the status label, the bell and the search text; each stays reachable.
  it("keeps status, notifications and search reachable when the top bar collapses", () => {
    shell(runtime({ inbox: "demo" }, createSignedOutTransport("web")));
    expect(screen.getByTitle("Signed out").getAttribute("role")).toBe("status");
    // A truncated workspace name shows in full on hover; the accessible name is unchanged.
    expect(screen.getByRole("button", { name: "Switch workspace: Nhà Sách Mây" }).getAttribute("title")).toBe("Nhà Sách Mây");
    fireEvent.click(screen.getByRole("button", { name: "Account: Duy, signed in" }));
    const note = screen.getByRole("menu", { name: "Account" }).querySelector(".menu-note");
    expect(note?.textContent).toContain("Signed out");
    expect(note?.querySelector(".live")).toBeTruthy();
    const quick = screen.getByRole("navigation", { name: "Quick navigation" });
    expect(Array.from(quick.querySelectorAll("a")).map((a) => a.getAttribute("aria-label"))).toContain("Inbox, 3 unread");
    fireEvent.click(screen.getByRole("button", { name: /Search/ }));
    expect(screen.getByRole("dialog")).toBeTruthy();
  });

  it("opens shortcut help with ? but not while typing", () => {
    shell(runtime({}));
    const input = document.createElement("input");
    document.body.append(input);
    fireEvent.keyDown(input, { key: "?", shiftKey: true });
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.keyDown(window, { key: "?", shiftKey: true });
    expect(screen.getByRole("dialog", { name: "Keyboard shortcuts" })).toBeTruthy();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    input.remove();
  });
});

function shellAt(path: string, rt: Runtime = runtime({ chat: "demo", members: "demo" })) {
  const router = createMemoryRouter(
    [
      {
        element: (
          <AppShell>
            <Outlet />
          </AppShell>
        ),
        children: [
          { path: "/chat", handle: { screen: "chat" }, element: <p>chat page</p> },
          { path: "/members", handle: { screen: "members" }, element: <p>members page</p> },
          { path: "/settings", handle: { screen: "settings" }, element: <p>settings page</p> },
          { path: "/workbench", handle: { screen: "workbench" }, element: <p>workbench page</p> },
        ],
      },
    ],
    { initialEntries: [path] },
  );
  render(
    <RuntimeProvider runtime={rt}>
      <RouterProvider router={router} />
    </RuntimeProvider>,
  );
  return router;
}

describe("shell chrome per screen", () => {
  it("lights Settings on a settings sub-page and drops the dock there", () => {
    shellAt("/members");
    const rail = screen.getByRole("navigation", { name: "Main navigation" });
    const current = rail.querySelectorAll('[aria-current="page"]');
    expect(Array.from(current).map((a) => a.getAttribute("aria-label"))).toEqual(["Settings"]);
    expect(screen.queryByRole("navigation", { name: "Mini-apps" })).toBeNull();
  });

  it("keeps the dock on chat and follows navigation", async () => {
    const router = shellAt("/chat");
    expect(screen.getByRole("navigation", { name: "Mini-apps" })).toBeTruthy();
    const chatLinks = () => screen.getAllByRole("link", { name: "Chat" });
    expect(chatLinks().map((a) => a.getAttribute("aria-current"))).toEqual(["page", "page"]);
    await act(async () => router.navigate("/settings"));
    expect(screen.queryByRole("navigation", { name: "Mini-apps" })).toBeNull();
    expect(chatLinks().map((a) => a.getAttribute("aria-current"))).toEqual([null, null]);
  });

  it("keeps the person's theme on the Workbench where it lists real DevBoxes", async () => {
    const rt = runtime({ workbench: "live" });
    rt.preferences.getState().setTheme("light");
    shellAt("/workbench", rt);
    await act(async () => {});
    expect(screen.getByText("workbench page")).toBeTruthy();
    expect(document.querySelector(".shell")?.getAttribute("data-theme")).toBeNull();
  });

  it("draws the whole shell dark on the Workbench without touching the theme preference", async () => {
    const rt = runtime({ chat: "demo", workbench: "demo" });
    rt.preferences.getState().setTheme("light");
    const router = shellAt("/chat", rt);
    const shellEl = () => document.querySelector(".shell");
    await act(async () => {});
    expect(document.documentElement.dataset.theme).toBe("light");
    expect(shellEl()?.getAttribute("data-theme")).toBeNull();
    await act(async () => router.navigate("/workbench"));
    expect(shellEl()?.getAttribute("data-theme")).toBe("dark");
    expect(shellEl()?.contains(screen.getByRole("navigation", { name: "Main navigation" }))).toBe(true);
    expect(rt.preferences.getState().theme).toBe("light");
    expect(document.documentElement.dataset.theme).toBe("light");
    await act(async () => router.navigate("/chat"));
    expect(shellEl()?.getAttribute("data-theme")).toBeNull();
    expect(rt.preferences.getState().theme).toBe("light");
  });
});

/** The whole app as the hosts mount it: status gate, router and the app-level stop lane. */
function app(rt: Runtime, path = "/") {
  const router = createMemoryRouter(
    [
      { path: "/login", element: <p>login page</p> },
      {
        element: (
          <AppShell>
            <Outlet />
          </AppShell>
        ),
        children: [
          { path: "/", handle: { screen: "home" }, element: <p>workspace content</p> },
          { path: "/settings", handle: { screen: "settings" }, element: <p>settings page</p> },
        ],
      },
    ],
    { initialEntries: [path] },
  );
  render(<App runtime={rt} router={router} />);
  return router;
}

describe("routed screen frame", () => {
  it("moves focus to the new screen when following a link removed the link, and leaves focus held elsewhere", async () => {
    const router = createMemoryRouter(
      [
        {
          element: (
            <AppShell>
              <Outlet />
            </AppShell>
          ),
          children: [
            { path: "/inbox", element: <Link to="/audit/t1">View trace</Link> },
            {
              path: "/audit/:id",
              element: (
                <main>
                  <Link to="/settings">Settings from trace</Link>
                </main>
              ),
            },
            { path: "/settings", element: <input aria-label="Name" ref={(el) => el?.focus()} /> },
          ],
        },
      ],
      { initialEntries: ["/inbox"] },
    );
    render(<App runtime={runtime({})} router={router} />);
    const follow = (name: string) => {
      const link = screen.getByRole("link", { name });
      link.focus();
      fireEvent.click(link);
    };
    const start = await screen.findByRole("link", { name: "View trace" });
    const frame = start.closest<HTMLElement>(".shell-route");
    // Opening the app moves nothing.
    expect(document.activeElement).toBe(document.body);

    follow("View trace");
    await screen.findByRole("link", { name: "Settings from trace" });
    expect(document.activeElement).toBe(frame);

    // Another window takes the keyboard and gives it back: the frame is still there to hold it.
    fireEvent.blur(frame as HTMLElement);
    expect(frame?.tabIndex).toBe(-1);
    expect(frame?.hasAttribute("tabindex")).toBe(true);

    // The command palette returns focus to the frame it was opened from.
    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    const palette = await screen.findByRole("dialog");
    expect(palette.contains(document.activeElement)).toBe(true);
    fireEvent.keyDown(document.activeElement as HTMLElement, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(document.activeElement).toBe(frame);

    // Once the page is pressed the frame takes no more focus, so the click lands as it always did.
    fireEvent.pointerDown(screen.getByRole("link", { name: "Settings from trace" }));
    expect(frame?.hasAttribute("tabindex")).toBe(false);

    // A screen that focuses its own field keeps it.
    follow("Settings from trace");
    const field = await screen.findByLabelText("Name");
    expect(document.activeElement).toBe(field);

    // A link that outlives the navigation keeps focus.
    const home = screen.getByRole("link", { name: "dewee home" });
    home.focus();
    await act(() => router.navigate("/inbox"));
    await screen.findByRole("link", { name: "View trace" });
    expect(document.activeElement).toBe(home);
  });

  it("puts a screen's side column and its main in one row frame", () => {
    const router = createMemoryRouter(
      [
        {
          element: (
            <AppShell>
              <Outlet />
            </AppShell>
          ),
          children: [
            {
              path: "/settings",
              handle: { screen: "settings" },
              element: (
                <>
                  <nav className="side" aria-label="Settings sections" />
                  <main className="main">settings body</main>
                </>
              ),
            },
          ],
        },
      ],
      { initialEntries: ["/settings"] },
    );
    render(<App runtime={runtime({})} router={router} />);
    const nav = screen.getByRole("navigation", { name: "Settings sections" });
    const main = screen.getByText("settings body");
    expect(nav.parentElement?.className).toBe("shell-route");
    expect(main.parentElement).toBe(nav.parentElement);
  });

  // jsdom draws nothing, so the layout contract is read from the shared stylesheet: the shell
  // column stacks banners above the screen, and the screen frame lays its children out in a row.
  it("lays the screen frame out as a row inside the shell column", () => {
    const css = tokensCss;
    const rule = (selector: string) => {
      const at = css.indexOf(`\n${selector} {`);
      expect(at, selector).toBeGreaterThanOrEqual(0);
      return css.slice(at, css.indexOf("}", at));
    };
    expect(rule(".shell-main")).toContain("flex-direction: column");
    const frame = rule(".shell-route");
    expect(frame).toContain("display: flex");
    expect(frame).not.toContain("column");
    expect(frame).toContain("min-height: 0");
  });
});

const pressStop = () => fireEvent.keyDown(window, { key: ">", code: "Period", ctrlKey: true, shiftKey: true });
const NOTHING = "Nothing is running, so there was nothing to stop.";
const hiddenAncestor = (el: Element) => el.closest('[inert],[aria-hidden="true"]');

describe("device stop lane across the app", () => {
  it("shows the stop bar under the top bar on any shell screen", async () => {
    app(runtime({}), "/settings");
    expect(screen.queryByRole("region", { name: "Device control" })).toBeNull();
    await act(async () => controlStarted({ id: "s1", agent: "Mây", device: "MacBook", stop: async () => {} }));
    const bar = screen.getByRole("region", { name: "Device control" });
    expect(bar.textContent).toContain("Mây is using MacBook");
    expect(bar.closest(".shell-main")).not.toBeNull();
  });

  /** Sign out from the account menu with an agent controlling the device. */
  /** Without a sign-in adapter (sign-in unavailable in this build), only the shell's routine runs. */
  async function signOutWhileControlled(stop: () => Promise<void>) {
    const router = app(runtime({}, undefined, { demo: false }));
    await act(async () => controlStarted({ id: "s1", agent: "Mây", device: "MacBook", detail: "Safari · 4 min left", stop }));
    fireEvent.click(screen.getByRole("button", { name: "Account: Duy, signed in" }));
    await act(async () => fireEvent.click(screen.getByRole("menuitem", { name: "Sign out" })));
    expect(router.state.location.pathname).toBe("/login");
    expect(screen.getByText("login page")).toBeTruthy();
  }
  const previousDetails = () => ["Mây", "MacBook", "Safari · 4 min left"].filter((text) => document.body.textContent?.includes(text));

  it("stops device control on sign-out and names nothing of it on the sign-in page", async () => {
    const stop = vi.fn(async () => {});
    await signOutWhileControlled(stop);
    expect(stop).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("region", { name: "Device control" })).toBeNull();
    expect(screen.getByText("Stopped. The agent from the previous session no longer controls this device.")).toBeTruthy();
    expect(previousDetails()).toEqual([]);
  });

  it("keeps a generic bar with a working Stop on the sign-in page when the stop cannot be confirmed", async () => {
    const stop = vi.fn(async () => Promise.reject(new Error("broker unreachable")));
    await signOutWhileControlled(stop);
    const bar = screen.getByRole("region", { name: "Device control" });
    expect(bar.textContent).toContain("An agent from the previous session is still controlling this device");
    expect(bar.textContent).toContain("The stop could not be confirmed");
    expect(previousDetails()).toEqual([]);
    await act(async () => pressStop());
    expect(stop).toHaveBeenCalledTimes(2);
  });

  it("keeps the bar and shortcut while a workspace switch is in progress", async () => {
    const stop = vi.fn(async () => {});
    useSession.getState().setWorkspaces(
      [
        { id: "w1", name: "Nhà Sách Mây" },
        { id: "w2", name: "Xưởng In" },
      ],
      () => new Promise(() => {}),
    );
    app(runtime({}));
    await act(async () => controlStarted({ id: "s1", agent: "Mây", device: "MacBook", stop }));
    fireEvent.click(screen.getByRole("button", { name: /Switch workspace/ }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: /Xưởng In/ }));
    expect(screen.getByText("Switching to Xưởng In…")).toBeTruthy();
    expect(screen.getByRole("region", { name: "Device control" })).toBeTruthy();
    await act(async () => pressStop());
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it("answers the shortcut on the start-up and unsupported-version screens", async () => {
    useAppStatus.setState({ boot: "pending" });
    app(runtime({}));
    expect(screen.getByText("Loading Dewee…")).toBeTruthy();
    await act(async () => pressStop());
    expect(screen.getByText(NOTHING).closest(".stop-note")).not.toBeNull();
    cleanup();
    useAppStatus.setState({ boot: "ready", unsupported: { client: "3", server: "2" } });
    app(runtime({}));
    expect(screen.getByText("This server needs a different version of Dewee")).toBeTruthy();
    await act(async () => controlStarted({ id: "s1", agent: "Mây", device: "MacBook", stop: async () => {} }));
    expect(screen.getByRole("region", { name: "Device control" })).toBeTruthy();
  });

  it("keeps Stop and the status announcements usable while a dialog is open", async () => {
    const stop = vi.fn(async () => {});
    app(runtime({}));
    await act(async () => controlStarted({ id: "s1", agent: "Mây", device: "MacBook", stop }));
    fireEvent.keyDown(window, { key: "?", shiftKey: true });
    const dialog = screen.getByRole("dialog", { name: "Keyboard shortcuts" });
    // The page behind the dialog is hidden; the stop lane and both live regions are not.
    expect(hiddenAncestor(screen.getByText("workspace content"))).not.toBeNull();
    const stopButton = screen.getByRole("button", { name: /Stop now/ });
    expect(hiddenAncestor(stopButton)).toBeNull();
    for (const region of document.querySelectorAll("[aria-live]")) expect(hiddenAncestor(region)).toBeNull();
    // Tab cycles through the dialog and the stop control, and nothing else.
    const close = screen.getByRole("button", { name: "Close" });
    expect(document.activeElement).toBe(close);
    fireEvent.keyDown(window, { key: "Tab" });
    expect(document.activeElement).toBe(stopButton);
    fireEvent.keyDown(window, { key: "Tab" });
    expect(document.activeElement).toBe(close);
    fireEvent.keyDown(window, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(stopButton);
    // Focus on Stop is not pulled back into the dialog, and Stop works.
    stopButton.focus();
    expect(document.activeElement).toBe(stopButton);
    await act(async () => fireEvent.click(stopButton));
    expect(stop).toHaveBeenCalledTimes(1);
    expect(dialog.isConnected).toBe(true);
    // The bar is gone; focus goes back into the dialog rather than to the page.
    expect(screen.queryByRole("region", { name: "Device control" })).toBeNull();
    expect(dialog.contains(document.activeElement)).toBe(true);
    // The confirmation is announced from outside the hidden page.
    const done = screen.getByText("Stopped. Mây no longer controls MacBook.");
    expect(hiddenAncestor(done)).toBeNull();
  });
});

/** The real route tree and app root, with a host sign-in adapter. */
function realApp(adapter: SignInAdapter, path = "/") {
  const router = createMemoryRouter(buildRoutes(), { initialEntries: [path] });
  render(
    <SignInAdapterProvider adapter={adapter}>
      <App runtime={runtime({}, undefined, { demo: false })} router={router} />
    </SignInAdapterProvider>,
  );
  return router;
}

describe("session end in the real app", () => {
  const CONTROL = { id: "s1", agent: "Mây", device: "MacBook", detail: "Safari · 4 min left" };
  const previousDetails = () => [CONTROL.agent, CONTROL.device, CONTROL.detail].filter((text) => document.body.textContent?.includes(text));
  beforeEach(() => useSession.setState({ user: null, workspace: null, workspaces: [] }));

  it("stops device control when the host ends the session, and keeps a generic Stop on sign-in if unconfirmed", async () => {
    const fake = createFakeAdapter({}, { status: "signed-in", account: TEST_ACCOUNT });
    const stop = vi.fn(async () => Promise.reject(new Error("broker unreachable")));
    const router = realApp(fake.adapter);
    await act(async () => controlStarted({ ...CONTROL, stop }));
    expect(screen.getByRole("region", { name: "Device control" }).textContent).toContain("Mây is using MacBook");

    await act(async () => fake.setSession({ status: "signed-out" }));

    expect(router.state.location.pathname).toBe("/login");
    expect(stop).toHaveBeenCalledTimes(1);
    const bar = screen.getByRole("region", { name: "Device control" });
    expect(bar.textContent).toContain("An agent from the previous session is still controlling this device");
    expect(bar.textContent).toContain("The stop could not be confirmed");
    expect(previousDetails()).toEqual([]);
    await act(async () => pressStop());
    expect(stop).toHaveBeenCalledTimes(2);
  });

  it("signs out through the host adapter from the account menu, so the whole session-end routine runs", async () => {
    const fake = createFakeAdapter({}, { status: "signed-in", account: TEST_ACCOUNT });
    const stop = vi.fn(async () => {});
    const router = realApp(fake.adapter);
    await act(async () => controlStarted({ ...CONTROL, stop }));
    await act(async () => useDock.setState({ installed: [{ id: "kho", name: "Kho", mono: "KHO", trust: "official", href: "/chat" }] }));
    fireEvent.click(screen.getByRole("button", { name: "Account: Lan, signed in" }));
    await act(async () => fireEvent.click(screen.getByRole("menuitem", { name: "Sign out" })));

    expect(fake.adapter.signOut).toHaveBeenCalledWith(TEST_ACCOUNT.id, expect.any(AbortSignal));
    expect(router.state.location.pathname).toBe("/login");
    expect(stop).toHaveBeenCalledTimes(1);
    expect(useDock.getState().installed).toBeNull();
    expect(screen.queryByRole("region", { name: "Device control" })).toBeNull();
    expect(previousDetails()).toEqual([]);
  });

  /** Open the avatar menu and choose Sign out. */
  const chooseSignOut = async () => {
    fireEvent.click(screen.getByRole("button", { name: "Account: Lan, signed in" }));
    await act(async () => fireEvent.click(screen.getByRole("menuitem", { name: /^Sign(ing)? out/ })));
  };

  it("stops device control first and says so, with Retry, when the sign-out left the account signed in", async () => {
    const signOut = vi.fn(async () => {});
    const fake = createFakeAdapter({ signOut }, { status: "signed-in", account: TEST_ACCOUNT });
    const stop = vi.fn(async () => {});
    const router = realApp(fake.adapter);
    await act(async () => controlStarted({ ...CONTROL, stop }));
    await chooseSignOut();

    expect(router.state.location.pathname).toBe("/");
    expect(stop).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("region", { name: "Device control" })).toBeNull();
    expect(screen.getAllByText("Couldn't sign out. You're still signed in on this device.").length).toBeGreaterThan(0);
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Try again" })));
    expect(signOut).toHaveBeenCalledTimes(2);
  });

  it("sends one sign-out when asked twice while the first is still running", async () => {
    const signOut = vi.fn(() => new Promise<void>(() => {}));
    const fake = createFakeAdapter({ signOut }, { status: "signed-in", account: TEST_ACCOUNT });
    const navigate = vi.fn();
    vi.useFakeTimers();
    try {
      const first = signOutHere(fake.adapter, () => {}, navigate, 1_000);
      await signOutHere(fake.adapter, () => {}, navigate, 1_000);
      expect(signOut).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1_000);
      await first;
      expect(useSession.getState()).toMatchObject({ signingOut: false, signOutFailed: "timeout" });
    } finally {
      vi.useRealTimers();
    }
  });

  /** Something this device keeps for the test account, as drafts and unsent messages are kept. */
  const keptForTestAccount = () => {
    const held = new Set([verifiedKey(TEST_ACCOUNT, "room:s-1")]);
    const stopKeeping = keepUntilSignOut({
      keys: () => held.keys(),
      discard: (keys) => {
        for (const key of keys) held.delete(key);
      },
    });
    return { held, stopKeeping };
  };

  it("reports a hanging sign-out and discards nothing when another account becomes active during the wait", async () => {
    const other = { ...TEST_ACCOUNT, id: "acc-other", user: { id: "u-other", name: "Minh" } };
    const signOut = vi.fn(() => new Promise<void>(() => {}));
    // The test account's sign-out never completes, so it is still stored on this device.
    const fake = createFakeAdapter(
      { signOut, listAccounts: async () => [TEST_ACCOUNT, other] },
      { status: "signed-in", account: TEST_ACCOUNT },
    );
    realApp(fake.adapter);
    const { held, stopKeeping } = keptForTestAccount();
    vi.useFakeTimers();
    try {
      await chooseSignOut();
      // Another window or the host makes another stored account active meanwhile.
      await act(async () => fake.setSession({ status: "signed-in", account: other }));
      await act(() => vi.advanceTimersByTimeAsync(SIGN_OUT_TIMEOUT_MS));
      expect(useSession.getState().signOutFailed).toBe("timeout");
      expect(screen.getAllByText("Signing out didn't finish in time. You're still signed in on this device.").length).toBeGreaterThan(0);
      expect(held.size).toBe(1);
    } finally {
      vi.useRealTimers();
      stopKeeping();
    }
  });

  it("ends the wait in time even when the stored accounts never load", async () => {
    const other = { ...TEST_ACCOUNT, id: "acc-other", user: { id: "u-other", name: "Minh" } };
    const holder: { fake?: ReturnType<typeof createFakeAdapter> } = {};
    const signOut = vi.fn(() => {
      holder.fake?.setSession({ status: "signed-in", account: other });
      return new Promise<void>(() => {});
    });
    holder.fake = createFakeAdapter(
      { signOut, listAccounts: () => new Promise<never>(() => {}) },
      { status: "signed-in", account: TEST_ACCOUNT },
    );
    const { held, stopKeeping } = keptForTestAccount();
    vi.useFakeTimers();
    try {
      const done = signOutHere(holder.fake.adapter, () => {}, vi.fn(), 1_000);
      await vi.advanceTimersByTimeAsync(1_000 + SIGN_OUT_CHECK_MS);
      await done;
      expect(useSession.getState()).toMatchObject({ signingOut: false, signOutFailed: "timeout" });
      expect(held.size).toBe(1);
    } finally {
      vi.useRealTimers();
      stopKeeping();
    }
  });

  it("settles a sign-out whose session ended though the adapter never answered, once the time is up", async () => {
    const holder: { fake?: ReturnType<typeof createFakeAdapter> } = {};
    const signOut = vi.fn(() => {
      // The session ends at once; the promise never settles.
      holder.fake?.setSession({ status: "signed-out" });
      return new Promise<void>(() => {});
    });
    holder.fake = createFakeAdapter({ signOut }, { status: "signed-in", account: TEST_ACCOUNT });
    const navigate = vi.fn();
    const { held, stopKeeping } = keptForTestAccount();
    vi.useFakeTimers();
    try {
      const done = signOutHere(holder.fake.adapter, () => {}, navigate, 1_000);
      await vi.advanceTimersByTimeAsync(999);
      expect(held.size).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      await done;
      expect(useSession.getState()).toMatchObject({ signingOut: false, signOutFailed: null });
      expect(held.size).toBe(0);
    } finally {
      vi.useRealTimers();
      stopKeeping();
    }
  });

  it("does not wait on a hanging adapter: control stops at once, presses do not pile up, and it gives up in time", async () => {
    let finish: () => void = () => {};
    const signOut = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const fake = createFakeAdapter({ signOut }, { status: "signed-in", account: TEST_ACCOUNT });
    const stop = vi.fn(async () => {});
    const router = realApp(fake.adapter);
    await act(async () => controlStarted({ ...CONTROL, stop }));
    const { held, stopKeeping } = keptForTestAccount();
    vi.useFakeTimers();
    try {
      await chooseSignOut();
      // Device control is stopped before the adapter answers.
      expect(stop).toHaveBeenCalledTimes(1);
      expect(signOut).toHaveBeenCalledTimes(1);
      expect(screen.getAllByText("Signing out…").length).toBeGreaterThan(0);
      // Choosing it again while busy sends nothing more.
      fireEvent.click(screen.getByRole("button", { name: "Account: Lan, signed in" }));
      const busy = screen.getByRole("menuitem", { name: "Signing out…" });
      expect(busy.getAttribute("aria-busy")).toBe("true");
      await act(async () => fireEvent.click(busy));
      expect(signOut).toHaveBeenCalledTimes(1);

      await act(() => vi.advanceTimersByTimeAsync(SIGN_OUT_TIMEOUT_MS));
      expect(screen.getAllByText("Signing out didn't finish in time. You're still signed in on this device.").length).toBeGreaterThan(0);
      expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
      expect(router.state.location.pathname).toBe("/");
      // Still signed in after the time limit: nothing is discarded.
      expect(held.size).toBe(1);

      // It finished after all: the session ends and the account's kept data is discarded.
      await act(async () => {
        fake.setSession({ status: "signed-out" });
        finish();
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(router.state.location.pathname).toBe("/login");
      expect(held.size).toBe(0);
    } finally {
      vi.useRealTimers();
      stopKeeping();
    }
  });
});

describe("drafts on sign-out from the account menu", () => {
  /** The real composer inside the shell, under the session scope and observer. */
  function composerInShell(adapter: SignInAdapter) {
    useSession.getState().setSession(TEST_ACCOUNT.user, TEST_ACCOUNT.workspace);
    const { runtime } = createTestRuntime({ demo: false });
    return renderScreen(
      runtime,
      <SessionScoped>
        <AppShell>
          <Composer draftKey="room:s-1" placeholder="Message" onSend={() => {}} />
        </AppShell>
      </SessionScoped>,
      "/chat/s-1",
      { adapter },
    );
  }
  const box = () => screen.getByRole("textbox", { name: "Message" }) as HTMLTextAreaElement;

  const OTHER_ACCOUNT = { ...TEST_ACCOUNT, id: "acc-other", user: { id: "u-other", name: "Minh" } };
  const unsent = (id: string) => ({ id, author: { kind: "me" as const, name: "Lan" }, text: "chưa gửi", delivery: "unknown" as const });
  const keptDraft = () => peekDraft(verifiedKey(TEST_ACCOUNT, "room:s-1"), "");

  /** Type a draft and keep one unsent message for this account and one for another, then sign out from the avatar menu. */
  async function menuSignOut(fake: ReturnType<typeof createFakeAdapter>) {
    const view = composerInShell(fake.adapter);
    fireEvent.change(box(), { target: { value: "nháp của Lan" } });
    recordUnsettled(verifiedKey(TEST_ACCOUNT, "room:s-1"), [unsent("m-lan")], true);
    recordUnsettled(verifiedKey(OTHER_ACCOUNT, "room:s-1"), [unsent("m-minh")], true);
    fireEvent.click(screen.getByRole("button", { name: "Account: Lan, signed in" }));
    await act(async () => fireEvent.click(screen.getByRole("menuitem", { name: "Sign out" })));
    // Something unsent would be lost: the shared confirmation asks first, with the shared counts.
    const dialog = screen.getByRole("dialog");
    expect(
      within(dialog).getByText("This device has 1 unsent message and 1 draft. Signing out discards them, and they can't be recovered."),
    ).toBeTruthy();
    expect(fake.adapter.signOut).not.toHaveBeenCalled();
    await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "Sign out" })));
    return view;
  }

  /** Sign out from the avatar menu, sign the same account back in and return to the room. */
  async function draftAfterMenuSignOut(fake: ReturnType<typeof createFakeAdapter>) {
    const { router } = await menuSignOut(fake);
    expect(router.state.location.pathname).toBe("/login");
    await act(async () => fake.setSession({ status: "signed-in", account: TEST_ACCOUNT }));
    await act(() => router.navigate("/chat/s-1"));
    return box().value;
  }

  afterEach(async () => {
    discardUnsettled();
    await announceSignOut(TEST_ACCOUNT);
    await announceSignOut(OTHER_ACCOUNT);
  });

  it("discards the account's drafts and unsent messages, as signing out from Settings does", async () => {
    const fake = createFakeAdapter({}, { status: "signed-in", account: TEST_ACCOUNT });
    expect(await draftAfterMenuSignOut(fake)).toBe("");
    // Only the account that signed out loses its unsent messages.
    expect(unsettledCount()).toBe(1);
    expect(unsettledCount(OTHER_ACCOUNT)).toBe(1);
  });

  it("keeps everything and sends no sign-out when the confirmation is cancelled", async () => {
    const fake = createFakeAdapter({}, { status: "signed-in", account: TEST_ACCOUNT });
    const { router } = composerInShell(fake.adapter);
    fireEvent.change(box(), { target: { value: "nháp của Lan" } });
    recordUnsettled(verifiedKey(TEST_ACCOUNT, "room:s-1"), [unsent("m-lan")], true);
    fireEvent.click(screen.getByRole("button", { name: "Account: Lan, signed in" }));
    await act(async () => fireEvent.click(screen.getByRole("menuitem", { name: "Sign out" })));
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByRole("heading", { name: "Sign out of Lan · Test Workspace?" })).toBeTruthy();
    await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" })));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(fake.adapter.signOut).not.toHaveBeenCalled();
    expect(router.state.location.pathname).toBe("/chat/s-1");
    expect(keptDraft()).toBe("nháp của Lan");
    expect(unsettledCount()).toBe(1);
  });

  it("returns focus to the avatar button after Cancel, since the menu item that asked has closed", async () => {
    const fake = createFakeAdapter({}, { status: "signed-in", account: TEST_ACCOUNT });
    composerInShell(fake.adapter);
    recordUnsettled(verifiedKey(TEST_ACCOUNT, "room:s-1"), [unsent("m-lan")], true);
    const trigger = screen.getByRole("button", { name: "Account: Lan, signed in" });
    act(() => trigger.focus());
    fireEvent.click(trigger);
    const item = screen.getByRole("menuitem", { name: "Sign out" });
    act(() => item.focus());
    await act(async () => fireEvent.click(item));
    const dialog = screen.getByRole("dialog");
    expect(item.isConnected).toBe(false);
    await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" })));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(trigger);
    expect(fake.adapter.signOut).not.toHaveBeenCalled();
  });

  it("asks first again from Try again, and signs out only on confirm", async () => {
    const signOut = vi.fn(async () => {
      throw new Error("server unreachable");
    });
    const fake = createFakeAdapter({ signOut }, { status: "signed-in", account: TEST_ACCOUNT });
    await menuSignOut(fake);
    expect(signOut).toHaveBeenCalledTimes(1);
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Try again" })));
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText(/This device has 1 unsent message and 1 draft\./)).toBeTruthy();
    expect(signOut).toHaveBeenCalledTimes(1);
    await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "Sign out" })));
    expect(signOut).toHaveBeenCalledTimes(2);
  });

  it("keeps the account's drafts and unsent messages when the sign-out fails", async () => {
    const signOut = vi.fn(async () => {
      throw new Error("server unreachable");
    });
    const fake = createFakeAdapter({ signOut }, { status: "signed-in", account: TEST_ACCOUNT });
    const { router } = await menuSignOut(fake);
    expect(signOut).toHaveBeenCalledTimes(1);
    expect(router.state.location.pathname).toBe("/chat/s-1");
    expect(screen.getAllByText("Couldn't sign out. You're still signed in on this device.").length).toBeGreaterThan(0);
    expect(box().value).toBe("nháp của Lan");
    expect(keptDraft()).toBe("nháp của Lan");
    expect(unsettledCount()).toBe(2);
  });

  it("discards them when the adapter rejects but the session did end", async () => {
    const holder: { fake?: ReturnType<typeof createFakeAdapter> } = {};
    const signOut = vi.fn(async () => {
      holder.fake?.setSession({ status: "signed-out" });
      throw new Error("server answered late");
    });
    holder.fake = createFakeAdapter({ signOut }, { status: "signed-in", account: TEST_ACCOUNT });
    expect(await draftAfterMenuSignOut(holder.fake)).toBe("");
  });
});

describe("route aliases", () => {
  it("sends the earlier control modes address to the current page", async () => {
    const router = createMemoryRouter(buildRoutes(), { initialEntries: ["/devices/control"] });
    render(<App runtime={runtime({})} router={router} />);
    await act(async () => {});
    expect(router.state.location.pathname).toBe("/devices/modes");
  });
});

describe("workspace menu", () => {
  it("lists the current workspace, explains the others and returns focus on Escape", () => {
    shell(runtime({}));
    const trigger = screen.getByRole("button", { name: "Switch workspace: Nhà Sách Mây" });
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    const menu = screen.getByRole("menu", { name: "Workspaces" });
    const current = screen.getByRole("menuitemradio", { name: /Nhà Sách Mây/ });
    expect(current.getAttribute("aria-checked")).toBe("true");
    expect(document.activeElement).toBe(current);
    expect(menu.textContent).toContain("appear here once sign-in with Dewee is available");
    fireEvent.keyDown(current, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it("shows only a skeleton while switching and clears workspace data first", async () => {
    let finish: (ws: { id: string; name: string }) => void = () => {};
    useSession.getState().setWorkspaces(
      [
        { id: "w1", name: "Nhà Sách Mây" },
        { id: "w2", name: "Xưởng In" },
      ],
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    useDock.getState().setApps([{ id: "kho", name: "Kho", mono: "KHO", trust: "official", href: "/chat" }]);
    shell(runtime({}));
    fireEvent.click(screen.getByRole("button", { name: /Switch workspace/ }));
    expect(screen.queryByText(/appear here once/)).toBeNull();
    fireEvent.click(screen.getByRole("menuitemradio", { name: /Xưởng In/ }));
    expect(screen.getByText("Switching to Xưởng In…")).toBeTruthy();
    expect(screen.queryByText("workspace content")).toBeNull();
    expect(useDock.getState().apps).toEqual([]);
    await act(async () => {
      finish({ id: "w2", name: "Xưởng In" });
      await settled();
    });
    expect(screen.getByText("workspace content")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Switch workspace: Xưởng In" })).toBeTruthy();
  });

  const CHECKING = "Checking which workspace is active… Changes are paused until it's confirmed.";
  it.each([
    ["refuses", () => Promise.reject(new WorkspaceSwitchRefused()), "Couldn't switch to Xưởng In. You're still in Nhà Sách Mây.", true],
    [
      "fails without a definite answer",
      () => Promise.reject(new Error("network")),
      `Couldn't confirm the switch to Xưởng In. ${CHECKING}`,
      false,
    ],
    [
      "answers with another workspace",
      async () => ({ id: "w9", name: "Elsewhere" }),
      `The server's answer didn't match Xưởng In. ${CHECKING}`,
      false,
    ],
  ])("returns to the current workspace's view with its dock and count when the server %s", async (_, switcher, banner, known) => {
    const kho = { id: "kho", name: "Kho", mono: "KHO", trust: "official" as const, href: "/chat" };
    useSession.getState().setWorkspaces(
      [
        { id: "w1", name: "Nhà Sách Mây" },
        { id: "w2", name: "Xưởng In" },
      ],
      switcher,
    );
    useDock.getState().setApps([kho]);
    useAppStatus.setState({ degraded: { chat: { lastUpdate: null } } });
    shell(runtime({}));
    expect(screen.getByText("Chat couldn't be reached yet.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Switch workspace/ }));
    await act(async () => {
      fireEvent.click(screen.getByRole("menuitemradio", { name: /Xưởng In/ }));
      await settled();
    });
    expect(screen.getByText("workspace content")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Switch workspace: Nhà Sách Mây" })).toBeTruthy();
    expect(screen.getAllByText(banner).length).toBeGreaterThan(0);
    // The previous workspace's degraded banner does not come back; the count and dock do.
    expect(screen.queryByText("Chat couldn't be reached yet.")).toBeNull();
    expect(useDock.getState().apps).toEqual([kho]);
    expect(useSession.getState().inboxCount).toBe(3);
    // Only a definite refusal says where the user is, and only that banner can be dismissed.
    expect(useSession.getState().workspaceUnconfirmed).toBe(!known);
    expect(document.body.textContent).not.toContain("Showing");
    const close = screen.queryByRole("button", { name: "Close" });
    expect(close !== null).toBe(known);
  });

  it.each([
    ["en", "The switch to Xưởng In was not completed. You're still in Nhà Sách Mây.", "Close"],
    ["vi", "Việc chuyển sang Xưởng In chưa hoàn tất. Bạn vẫn đang ở Nhà Sách Mây.", "Đóng"],
  ] as const)(
    "says in %s which workspace is current after a switch that was not completed, until it is closed",
    async (locale, text, close) => {
      const rt = runtime({});
      rt.preferences.getState().setLocale(locale);
      shell(rt);
      act(() => useSession.setState({ switchFailed: { target: { id: "w2", name: "Xưởng In" }, reason: "incomplete" } }));
      expect(document.querySelector("[aria-live=polite]")?.textContent).toContain(text);
      expect(document.querySelector(".sysbanner")?.textContent).toContain(text);
      fireEvent.click(screen.getByRole("button", { name: close }));
      expect(screen.queryByText(text)).toBeNull();
    },
  );

  it("says so when a timed-out switch finishes after all", async () => {
    let finish: (ws: { id: string; name: string }) => void = () => {};
    useSession.getState().setWorkspaces(
      [
        { id: "w1", name: "Nhà Sách Mây" },
        { id: "w2", name: "Xưởng In" },
      ],
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    shell(runtime({}));
    vi.useFakeTimers();
    try {
      fireEvent.click(screen.getByRole("button", { name: /Switch workspace/ }));
      fireEvent.click(screen.getByRole("menuitemradio", { name: /Xưởng In/ }));
      await act(() => vi.advanceTimersByTimeAsync(LOAD_TIMEOUT_MS));
      expect(screen.getAllByText(`Switching to Xưởng In is taking longer than expected. ${CHECKING}`).length).toBeGreaterThan(0);
      expect(screen.getByRole("button", { name: "Switch workspace: Nhà Sách Mây" })).toBeTruthy();
      await act(async () => {
        finish({ id: "w2", name: "Xưởng In" });
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(screen.getAllByText("The switch to Xưởng In finished after all.").length).toBeGreaterThan(0);
      expect(screen.getByRole("button", { name: "Switch workspace: Xưởng In" })).toBeTruthy();
      expect(useSession.getState().workspaceUnconfirmed).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("account menu", () => {
  it("returns focus to the account button after closing shortcut help opened from it", () => {
    shell(runtime({}));
    const trigger = screen.getByRole("button", { name: "Account: Duy, signed in" });
    trigger.focus();
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole("menuitem", { name: /Keyboard shortcuts/ }));
    const dialog = screen.getByRole("dialog", { name: "Keyboard shortcuts" });
    expect(dialog.contains(document.activeElement)).toBe(true);
    fireEvent.keyDown(document.activeElement ?? window, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it("keeps the saved dock pins when signing out", () => {
    const lich = { id: "lich", name: "Lịch", mono: "LỊCH", trust: "official" as const, href: "/apps/lich" };
    useSession.setState({ server: "srv-a" });
    const key = pinKey(useSession.getState()) as string;
    saveDockPins(key, ["lich"]);
    useDock.setState({ apps: [], activeId: null, installed: [lich] });
    const router = shell(runtime({}, undefined, { demo: false }));
    expect(useDock.getState().apps).toEqual([lich]);
    fireEvent.click(screen.getByRole("button", { name: "Account: Duy, signed in" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Sign out" }));
    expect(router.state.location.pathname).toBe("/login");
    expect(useDock.getState().apps).toEqual([]);
    expect(loadDockPins(key)).toEqual(["lich"]);
  });

  it("changes language and signs out to the sign-in page", () => {
    const rt = runtime({});
    const router = shell(rt);
    fireEvent.click(screen.getByRole("button", { name: "Account: Duy, signed in" }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: "Tiếng Việt" }));
    expect(rt.preferences.getState().locale).toBe("vi");
    fireEvent.click(screen.getByRole("button", { name: "Tài khoản: Duy, đã đăng nhập" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Đăng xuất" }));
    expect(useSession.getState().user).toBeNull();
    expect(useSession.getState().workspace).toBeNull();
    expect(router.state.location.pathname).toBe("/login");
  });
});

function fakePwa(initial: Partial<PwaSnapshot>): PwaHost & { set(p: Partial<PwaSnapshot>): void } {
  let snap: PwaSnapshot = { install: "unsupported", installHintDismissed: false, updateReady: false, reloadRequired: false, ...initial };
  const listeners = new Set<() => void>();
  return {
    ...NO_PWA,
    getSnapshot: () => snap,
    subscribe: (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    dismissInstallHint: vi.fn(() => {
      snap = { ...snap, installHintDismissed: true };
      for (const l of listeners) l();
    }),
    applyUpdate: vi.fn(async () => {}),
    reload: vi.fn(),
    reloadFromNetwork: vi.fn(async () => {}),
    promptInstall: vi.fn(async () => {}),
    set(p) {
      snap = { ...snap, ...p };
      for (const l of listeners) l();
    },
  };
}

function Broken(): never {
  throw new Error("chunk failed");
}

describe("reload actions", () => {
  it("retries a failed page with a plain reload that keeps the offline app shell", () => {
    const pwa = fakePwa({});
    const router = createMemoryRouter([{ path: "/", element: <Broken />, errorElement: <RouteError /> }]);
    vi.spyOn(console, "error").mockImplementation(() => {});
    render(
      <RuntimeProvider runtime={runtime({}, undefined, { pwa })}>
        <RouterProvider router={router} />
      </RuntimeProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Reload" }));
    expect(pwa.reload).toHaveBeenCalledTimes(1);
    expect(pwa.reloadFromNetwork).not.toHaveBeenCalled();
    vi.mocked(console.error).mockRestore();
  });

  it("reloads from the network only when the server needs a different client version", () => {
    const pwa = fakePwa({});
    useAppStatus.setState({ unsupported: { client: "3", server: "2" } });
    render(
      <RuntimeProvider runtime={runtime({}, undefined, { pwa })}>
        <UnsupportedVersion />
      </RuntimeProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Reload" }));
    expect(pwa.reloadFromNetwork).toHaveBeenCalledTimes(1);
    expect(pwa.reload).not.toHaveBeenCalled();
  });
});

describe("PWA prompts", () => {
  it("offers install once and remembers dismissal", () => {
    const pwa = fakePwa({ install: "available" });
    shell(runtime({}, undefined, { pwa }));
    expect(screen.getByText("Open it from your home screen or dock, like any other app.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Not now" }));
    expect(pwa.dismissInstallHint).toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "Not now" })).toBeNull();
  });

  it("shows nothing without a PWA host (desktop)", () => {
    shell(runtime({}));
    expect(screen.queryByText("A new version of Dewee Chat is ready")).toBeNull();
    expect(screen.queryByText("Install Dewee Chat")).toBeNull();
  });

  it("never reloads for an update while a draft is unsent", () => {
    const pwa = fakePwa({ updateReady: true, installHintDismissed: true });
    shell(runtime({}, undefined, { pwa }));
    const draft = document.createElement("textarea");
    draft.value = "chưa gửi";
    document.body.append(draft);
    fireEvent.click(screen.getByRole("button", { name: "Reload now" }));
    expect(pwa.applyUpdate).not.toHaveBeenCalled();
    expect(screen.getByText(/Send or clear your unsent message first/)).toBeTruthy();
    draft.value = "";
    fireEvent.click(screen.getByRole("button", { name: "Reload now" }));
    expect(pwa.applyUpdate).toHaveBeenCalledTimes(1);
    draft.remove();
  });

  it("counts a single-line composer as an unsent draft, but not a search box", () => {
    const pwa = fakePwa({ updateReady: true, installHintDismissed: true });
    shell(runtime({}, undefined, { pwa }));
    const search = document.createElement("input");
    search.type = "search";
    search.value = "kho";
    const reply = document.createElement("input");
    reply.value = "chưa gửi";
    document.body.append(search, reply);
    fireEvent.click(screen.getByRole("button", { name: "Reload now" }));
    expect(pwa.applyUpdate).not.toHaveBeenCalled();
    reply.remove();
    fireEvent.click(screen.getByRole("button", { name: "Reload now" }));
    expect(pwa.applyUpdate).toHaveBeenCalledTimes(1);
    search.remove();
  });

  it("after an update in another tab, waits for a page change without a draft before reloading", async () => {
    const pwa = fakePwa({ updateReady: true, installHintDismissed: true });
    const router = createMemoryRouter(
      [
        {
          element: (
            <AppShell>
              <Outlet />
            </AppShell>
          ),
          children: [
            { path: "/", element: <p>first page</p> },
            { path: "/next", element: <p>next page</p> },
            { path: "/third", element: <p>third page</p> },
          ],
        },
      ],
      { initialEntries: ["/"] },
    );
    render(
      <RuntimeProvider runtime={runtime({}, undefined, { pwa })}>
        <RouterProvider router={router} />
      </RuntimeProvider>,
    );
    const draft = document.createElement("textarea");
    draft.value = "chưa gửi";
    document.body.append(draft);
    // Another tab chose Reload now: this tab is told, not reloaded.
    act(() => pwa.set({ updateReady: false, reloadRequired: true }));
    expect(screen.getByText("Dewee Chat was updated in another tab")).toBeTruthy();
    expect(pwa.applyUpdate).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Reload now" }));
    expect(pwa.applyUpdate).not.toHaveBeenCalled();
    expect(screen.getByText(/Send or clear your unsent message first/)).toBeTruthy();
    await act(async () => router.navigate("/next"));
    expect(screen.getByText("next page")).toBeTruthy();
    expect(pwa.applyUpdate).not.toHaveBeenCalled();
    draft.value = "";
    await act(async () => router.navigate("/third"));
    expect(pwa.applyUpdate).toHaveBeenCalledTimes(1);
    draft.remove();
  });

  it("applies a postponed update on the next navigation", async () => {
    const pwa = fakePwa({ updateReady: true, installHintDismissed: true });
    const router = createMemoryRouter(
      [
        {
          element: (
            <AppShell>
              <Outlet />
            </AppShell>
          ),
          children: [
            { path: "/", element: <p>first page</p> },
            { path: "/next", element: <p>next page</p> },
          ],
        },
      ],
      { initialEntries: ["/"] },
    );
    render(
      <RuntimeProvider runtime={runtime({}, undefined, { pwa })}>
        <RouterProvider router={router} />
      </RuntimeProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Later" }));
    expect(screen.queryByRole("button", { name: "Reload now" })).toBeNull();
    expect(pwa.applyUpdate).not.toHaveBeenCalled();
    await act(async () => router.navigate("/next"));
    expect(screen.getByText("next page")).toBeTruthy();
    expect(pwa.applyUpdate).toHaveBeenCalledTimes(1);
  });
});
