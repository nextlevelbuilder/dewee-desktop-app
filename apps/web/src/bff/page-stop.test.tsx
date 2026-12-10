// @vitest-environment jsdom
import {
  App,
  createRouter,
  endAccountOnDevice,
  type Runtime,
  type SignedInAccount,
  SignInAdapterProvider,
  useSession,
} from "@dewee/app-core";
import { createPreferences, memoryStorage } from "@dewee/core";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { StrictMode, useEffect, useState } from "react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { browserNavigator, probeBff } from "./bff-runtime";
import type { PageStop } from "./bff-sign-in-adapter";
import { describePageStop, PageStopGate } from "./page-stop";
import pageStopCss from "./page-stop.css?raw";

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
afterEach(cleanup);

const FROM: SignedInAccount = {
  id: "u_1",
  user: { id: "u_1", name: "Lan Nguyen" },
  workspace: { id: "ws_1", name: "Acme Corp" },
  server: "cloud",
  where: "issuer.example",
};

/** A stateful part of the app that counts its mounts. */
let draftMounts = 0;
function Draft() {
  const [text, setText] = useState("");
  useEffect(() => {
    draftMounts += 1;
  }, []);
  return <textarea aria-label="Message" value={text} onChange={(e) => setText(e.target.value)} />;
}

function source(initial: PageStop | null = null) {
  let stop = initial;
  const listeners = new Set<() => void>();
  return {
    stopped: () => stop,
    onStopped: (l: () => void) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    continueAsSignedInAccount: vi.fn(),
    reloadPage: vi.fn(),
    raise(next: PageStop) {
      stop = next;
      for (const l of listeners) l();
    },
  };
}

describe("page stop copy", () => {
  it("names the account now signed in and says unsent work was not kept, in English and Vietnamese", () => {
    const en = describePageStop({ reason: "account-changed", from: FROM, to: "Bình" }, "en");
    expect(en).toEqual({
      title: "You're now signed in as Bình in another tab",
      body: "Unsent messages from the previous account were not kept.",
      action: "Continue as Bình",
    });
    expect(describePageStop({ reason: "account-changed", from: FROM, to: "Bình" }, "vi")).toEqual({
      title: "Bạn đang đăng nhập bằng Bình ở một thẻ khác",
      body: "Tin nhắn chưa gửi của tài khoản trước không được giữ lại.",
      action: "Tiếp tục với Bình",
    });
    expect(describePageStop({ reason: "client-outdated" }, "en")).toEqual({
      title: "Dewee Chat was updated",
      body: "Reload to continue.",
      action: "Reload",
    });
    expect(describePageStop({ reason: "client-outdated" }, "vi").title).toBe("Dewee Chat đã được cập nhật");
    for (const locale of ["en", "vi"] as const) {
      for (const stop of [{ reason: "account-changed", from: FROM, to: null }, { reason: "client-outdated" }] as PageStop[]) {
        const copy = describePageStop(stop, locale);
        const text = `${copy.title} ${copy.body} ${copy.action}`;
        // No raw code, placeholder or anything of the previous account.
        expect(text).not.toMatch(/\{|_|[A-Z]{4,}|Lan|Acme/);
      }
    }
  });
});

describe("page stop gate", () => {
  it("replaces the whole app with one screen and one action once the account changed, and ends the previous account", () => {
    const s = source();
    const endAccount = vi.fn();
    render(
      <PageStopGate adapter={s} locale="en" endAccount={endAccount}>
        <nav>Lan Nguyen · Acme Corp</nav>
        <textarea aria-label="Message" defaultValue="unsent for Lan" />
      </PageStopGate>,
    );
    expect(screen.getByText("Lan Nguyen · Acme Corp")).toBeTruthy();
    expect(endAccount).not.toHaveBeenCalled();
    // Someone is typing when the page changes under them.
    screen.getByRole("textbox").focus();

    act(() => s.raise({ reason: "account-changed", from: FROM, to: "Bình" }));
    expect(document.body.textContent).not.toMatch(/Lan|Acme|unsent for/);
    expect(screen.queryByRole("textbox")).toBeNull();
    // What happened is the page's heading, and focus is on it, so a screen reader says it.
    const heading = screen.getByRole("heading", { level: 1, name: "You're now signed in as Bình in another tab" });
    expect(document.activeElement).toBe(heading);
    expect(screen.getByRole("main", { name: "You're now signed in as Bình in another tab" })).toBeTruthy();
    expect(screen.getByText("Unsent messages from the previous account were not kept.")).toBeTruthy();
    expect(screen.getAllByRole("button")).toHaveLength(1);
    expect(endAccount).toHaveBeenCalledExactlyOnceWith(FROM);
    fireEvent.click(screen.getByRole("button", { name: "Continue as Bình" }));
    expect(s.continueAsSignedInAccount).toHaveBeenCalledOnce();
  });

  it("keeps the app mounted as it was under a reload notice when the page is out of date", () => {
    const s = source();
    const endAccount = vi.fn();
    draftMounts = 0;
    render(
      <PageStopGate adapter={s} locale="vi" endAccount={endAccount}>
        <p>the app</p>
        <Draft />
      </PageStopGate>,
    );
    // The status region is there before it has anything to say, so screen readers announce what appears in it.
    const status = screen.getByRole("status");
    expect(status.textContent).toBe("");
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "unsent words" } });

    act(() => s.raise({ reason: "client-outdated" }));
    expect(screen.getByText("the app")).toBeTruthy();
    expect(draftMounts).toBe(1);
    expect((screen.getByRole("textbox") as HTMLTextAreaElement).value).toBe("unsent words");
    expect(screen.getByRole("status")).toBe(status);
    expect(status.textContent).toBe("Dewee Chat đã được cập nhật. Hãy tải lại để tiếp tục.");
    // Out of the page's flow: below the full-height shell it would give every page a scrollbar.
    const placed = getComputedStyle(status);
    expect([placed.position, placed.top, placed.left]).toEqual(["fixed", "0px", "0px"]);
    fireEvent.click(screen.getByRole("button", { name: "Tải lại" }));
    expect(s.reloadPage).toHaveBeenCalledOnce();
    expect(endAccount).not.toHaveBeenCalled();
  });

  it("focuses its heading without keyboard focus indication, and leaves keyboard focus to the shared outline", () => {
    const focus = vi.spyOn(HTMLElement.prototype, "focus");
    try {
      const s = source();
      render(
        <PageStopGate adapter={s} locale="en" endAccount={vi.fn()}>
          <p>the app</p>
        </PageStopGate>,
      );
      act(() => s.raise({ reason: "account-changed", from: FROM, to: "Bình" }));
      const heading = screen.getByRole("heading", { level: 1 });
      expect(document.activeElement).toBe(heading);
      // The page moved focus, so the browser is asked not to show it as keyboard focus.
      expect(focus.mock.contexts.at(-1)).toBe(heading);
      expect(focus).toHaveBeenLastCalledWith({ focusVisible: false });
      // Browsers that ignore that still draw no box for focus they do not show as keyboard
      // focus: the gate loads that rule into the page itself (the stylesheet it imports).
      const rules = [...document.styleSheets]
        .flatMap((sheet) => [...sheet.cssRules])
        .filter((r): r is CSSStyleRule => r instanceof CSSStyleRule);
      const quiet = rules.filter((r) => r.style.getPropertyValue("outline") === "none" || r.style.outlineStyle === "none");
      // Only focus the browser does not show as keyboard focus loses the outline.
      expect(quiet.map((r) => r.selectorText)).toEqual([".page-stop-heading:focus:not(:focus-visible)"]);
      expect(heading.matches(".page-stop-heading:focus")).toBe(true);
      // The rule loaded is the one in the gate's stylesheet.
      expect(pageStopCss).toContain(".page-stop-heading:focus:not(:focus-visible)");
    } finally {
      focus.mockRestore();
    }
  });

  it("ends the previous account once, even when React runs its effects twice", () => {
    const s = source();
    const endAccount = vi.fn();
    render(
      <StrictMode>
        <PageStopGate adapter={s} locale="en" endAccount={endAccount}>
          <p>the app</p>
        </PageStopGate>
      </StrictMode>,
    );
    act(() => s.raise({ reason: "account-changed", from: FROM, to: null }));
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Another tab is now signed in with a different account");
    expect(endAccount).toHaveBeenCalledExactlyOnceWith(FROM);
  });

  it("reloads an out-of-date page through the installed app's update path, past its cached shell", async () => {
    const fetch: typeof globalThis.fetch = async (input) => {
      const p = String(input);
      if (p === "/bff/session")
        return Response.json({
          signIn: "available",
          issuer: "https://issuer.example",
          session: { user: { id: "u_1", email: "lan@example.com", displayName: "Lan" }, expiresAt: "" },
          csrfToken: "a".repeat(43),
        });
      if (p.startsWith("/bff/api/workspaces?") || p === "/bff/api/workspaces")
        return Response.json({ workspaces: [{ id: "ws_1", name: "Acme Corp", status: "active" }] });
      return Response.json({ error: { code: "client_outdated", message: "Dewee Chat was updated. Reload to continue." } }, { status: 409 });
    };
    let updateReady = false;
    const pwa = {
      getSnapshot: () => ({ install: "unsupported" as const, installHintDismissed: true, updateReady, reloadRequired: false }),
      subscribe: () => () => {},
      promptInstall: vi.fn(async () => {}),
      dismissInstallHint: vi.fn(),
      applyUpdate: vi.fn(async () => {}),
      reload: vi.fn(),
      reloadFromNetwork: vi.fn(async () => {}),
    };
    const probe = await probeBff({ fetch, nav: browserNavigator(pwa), timeoutMs: 1_000 });
    if (probe.status !== "ready") throw new Error("probe");
    await probe.bff.parts.transport.request("chat.abort", { sessionKey: "k" }).catch(() => undefined);
    render(
      <PageStopGate adapter={probe.bff.adapter} locale="en">
        <p>the app</p>
      </PageStopGate>,
    );
    // No new version is waiting: reload past the cached app shell.
    fireEvent.click(screen.getByRole("button", { name: "Reload" }));
    expect(pwa.reloadFromNetwork).toHaveBeenCalledOnce();
    // A new version is waiting: activate it.
    updateReady = true;
    fireEvent.click(screen.getByRole("button", { name: "Reload" }));
    expect(pwa.applyUpdate).toHaveBeenCalledOnce();
    expect(pwa.reload).not.toHaveBeenCalled();
  });
});

describe("account changed in the real app", () => {
  it("leaves nothing of the previous account rendered or in the shell", async () => {
    let current = { id: "u_1", email: "lan@example.com", displayName: "Lan Nguyen", csrf: "a".repeat(43) };
    const asked: string[] = [];
    const fetch: typeof globalThis.fetch = async (input) => {
      const p = String(input);
      asked.push(p);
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
    window.history.pushState(null, "", "/agents");
    const endAccount = vi.fn(endAccountOnDevice);
    render(
      <PageStopGate adapter={probe.bff.adapter} locale="en" endAccount={endAccount}>
        <SignInAdapterProvider adapter={probe.bff.adapter}>
          <App runtime={runtime} router={createRouter("browser")} />
        </SignInAdapterProvider>
      </PageStopGate>,
    );
    expect(await screen.findByText("Ledger Agent", undefined, { timeout: 5_000 })).toBeTruthy();
    expect(useSession.getState().user?.id).toBe("u_1");

    // Another tab signs Lan out and Bình in; this tab reads the session again.
    current = { id: "u_2", email: "binh@example.com", displayName: "Bình", csrf: "b".repeat(43) };
    await act(() => probe.bff.adapter.discover("https://issuer.example", "cloud", new AbortController().signal).then(() => {}));

    await waitFor(() => expect(screen.getByText("You're now signed in as Bình in another tab")).toBeTruthy());
    expect(document.body.textContent).not.toMatch(/Lan|Acme|Ledger/);
    expect(endAccount).toHaveBeenCalledWith(expect.objectContaining({ id: "u_1" }));
    expect(useSession.getState()).toMatchObject({ user: null, workspace: null, workspaces: [] });
    // Nothing more was asked for the previous account after the session read.
    expect(asked.at(-1)).toBe("/bff/session");
  }, 15_000);
});
