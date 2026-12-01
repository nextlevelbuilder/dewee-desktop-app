// @vitest-environment jsdom
import { App, createRouter, type Runtime, SignInAdapterProvider } from "@dewee/app-core";
import { createPreferences, memoryStorage } from "@dewee/core";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { browserNavigator, probeBff } from "./bff-runtime";
import { BootScreen, SignInNoticeBanner } from "./boot-screen";
import { describeNotice, NOTICE_REASONS, type NoticeReason, NoticeStore, takeSignInReason } from "./sign-in-notice";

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

function fakeHistory(state: unknown = { usr: { from: "/chat/k" }, key: "a", idx: 0 }) {
  return { state, replaceState: vi.fn<(data: unknown, unused: string, url?: string) => void>() };
}

describe("one-time sign-in reason", () => {
  it("reads an allowed reason once and removes it from the address, keeping the router state", () => {
    const history = fakeHistory();
    const reason = takeSignInReason({ href: "https://chat.example/login?sign_in=rate_limited&x=1#top" }, history);
    expect(reason).toBe("rate_limited");
    expect(history.replaceState).toHaveBeenCalledExactlyOnceWith(history.state, "", "/login?x=1#top");
  });

  it("ignores and still removes a value outside the allowlist; leaves other addresses alone", () => {
    const history = fakeHistory();
    expect(takeSignInReason({ href: "https://chat.example/login?sign_in=%3Cscript%3E" }, history)).toBeNull();
    expect(history.replaceState).toHaveBeenCalledWith(history.state, "", "/login");
    const untouched = fakeHistory();
    expect(takeSignInReason({ href: "https://chat.example/chat?q=sign_in" }, untouched)).toBeNull();
    expect(untouched.replaceState).not.toHaveBeenCalled();
  });

  it("has human copy in English and Vietnamese for every reason, with no raw codes", () => {
    for (const reason of NOTICE_REASONS) {
      for (const locale of ["en", "vi"] as const) {
        const copy = describeNotice(reason, locale);
        expect(copy.title.length).toBeGreaterThan(5);
        expect(copy.body.length).toBeGreaterThan(5);
        expect(`${copy.title} ${copy.body}`).not.toMatch(/_|[A-Z]{4,}/);
      }
    }
    expect(describeNotice("failed", "en").tone).toBe("bad");
    expect(describeNotice("rate_limited", "en").tone).toBe("warn");
    expect(describeNotice("session_ended", "vi").title).toBe("Vui lòng đăng nhập lại");
  });

  it("tells the older tab that sign-in continued in another tab, not that it failed", () => {
    const en = describeNotice("superseded", "en");
    expect(en.title).toBe("Sign-in continued in another tab");
    expect(en.tone).toBe("warn");
    expect(describeNotice("superseded", "vi").title).toBe("Đăng nhập đã tiếp tục ở thẻ khác");
    const history = fakeHistory();
    expect(takeSignInReason({ href: "https://chat.example/login?sign_in=superseded" }, history)).toBe("superseded");
    expect(en.title).not.toBe(describeNotice("failed", "en").title);
  });

  it("shows the notice over the app until dismissed", () => {
    const store = new NoticeStore();
    render(<SignInNoticeBanner store={store} locale="en" />);
    expect(screen.queryByRole("status")).toBeNull();
    act(() => store.show("expired"));
    expect(screen.getByRole("status").textContent).toContain("Sign-in took too long");
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByRole("status")).toBeNull();
    act(() => store.show("failed"));
    expect(screen.getByRole("alert").textContent).toContain("Sign-in didn't finish");
  });
});

describe("boot screen", () => {
  it("renders a skeleton while loading and an offline state with retry", () => {
    const { rerender } = render(<BootScreen view={{ kind: "loading" }} locale="en" />);
    expect(document.querySelector("[aria-busy='true']")).not.toBeNull();
    const retry = vi.fn();
    rerender(<BootScreen view={{ kind: "offline", retrying: false, retry }} locale="vi" />);
    expect(screen.getByText("Chưa kết nối được Dewee Chat")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Thử lại" }));
    expect(retry).toHaveBeenCalledOnce();
    rerender(<BootScreen view={{ kind: "offline", retrying: true, retry }} locale="en" />);
    expect((screen.getByRole("button", { name: "Trying again…" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("says a throttled service is busy, not unreachable, in English and Vietnamese", () => {
    const retry = vi.fn();
    const { rerender } = render(<BootScreen view={{ kind: "busy", retrying: false, retry }} locale="en" />);
    expect(screen.getByText("Dewee Chat is busy")).toBeTruthy();
    expect(screen.getByText(/try again shortly/)).toBeTruthy();
    expect(screen.queryByText("Can't reach Dewee Chat")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(retry).toHaveBeenCalledOnce();
    rerender(<BootScreen view={{ kind: "busy", retrying: false, retry }} locale="vi" />);
    expect(screen.getByText("Dewee Chat đang bận")).toBeTruthy();
    expect(screen.getByText(/tự thử lại sau giây lát/)).toBeTruthy();
    expect(screen.queryByText("Chưa kết nối được Dewee Chat")).toBeNull();
  });
});

const ACME = () => Response.json({ workspaces: [{ id: "ws_1", name: "Acme", status: "active" }] });

/**
 * The real app on the BFF parts, signed in, at `path`; `answer` serves the relay and
 * `workspaces` the workspace list (plain and `fresh=1` reads). Every path asked is recorded.
 */
async function mountSignedIn(
  path: string,
  answer: (path: string) => Response,
  { notify, workspaces = ACME }: { notify?: (r: NoticeReason) => void; workspaces?: (path: string) => Response } = {},
) {
  const asked: string[] = [];
  const fetch: typeof globalThis.fetch = async (input) => {
    const p = String(input);
    asked.push(p);
    if (p === "/bff/session")
      return Response.json({
        signIn: "available",
        issuer: "https://issuer.example",
        session: { user: { id: "u_1", email: "an@example.com", displayName: "An" }, expiresAt: "" },
        csrfToken: "c".repeat(43),
      });
    if (p === "/bff/api/workspaces" || p === "/bff/api/workspaces?fresh=1") return workspaces(p);
    return answer(p);
  };
  const probe = await probeBff({ fetch, nav: browserNavigator(), timeoutMs: 1_000, notify });
  if (probe.status !== "ready") throw new Error("probe");
  const runtime: Runtime = {
    platform: "web",
    demo: false,
    ...probe.bff.parts,
    preferences: createPreferences(memoryStorage(), "en"),
    openExternal: () => {},
  };
  window.history.pushState(null, "", path);
  render(
    <SignInAdapterProvider adapter={probe.bff.adapter}>
      <App runtime={runtime} router={createRouter("browser")} />
    </SignInAdapterProvider>,
  );
  return { ...probe.bff, asked };
}

describe("new conversation on the web", () => {
  it("shows an honest unavailable state instead of a form that cannot work", async () => {
    await mountSignedIn("/rooms/new", () => Response.json({ agents: [], sessions: [] }));
    expect(await screen.findByText("Not available on this server")).toBeTruthy();
    expect(window.location.pathname).toBe("/rooms/new");
  });
});

describe("no open workspace in the real app", () => {
  let activeUntil = 0;
  const activate = () => {
    activeUntil = Date.now() + 5_000;
  };
  beforeAll(() => {
    // jsdom has no user activation: a press makes the page active for a few seconds, as browsers do.
    Object.defineProperty(navigator, "userActivation", {
      configurable: true,
      get: () => ({ isActive: Date.now() < activeUntil, hasBeenActive: activeUntil > 0 }),
    });
    window.addEventListener("click", activate, true);
  });
  afterAll(() => {
    window.removeEventListener("click", activate, true);
    Reflect.deleteProperty(navigator, "userActivation");
  });

  it("offers Retry, and a press asks the server past the BFF's cached answer", async () => {
    let ready = false;
    const none = () => Response.json({ workspaces: [] });
    const { asked, adapter } = await mountSignedIn("/agents", () => Response.json({ agents: [] }), {
      // Until a fresh read, the BFF answers "none open" from its short cache.
      workspaces: (p) => (ready && p.endsWith("?fresh=1") ? ACME() : none()),
    });
    const retry = await screen.findByRole("button", { name: "Try again" }, { timeout: 8_000 });
    // The workspace is set up meanwhile; the first load and the automatic retry used the cache.
    ready = true;
    expect(asked.filter((p) => p.startsWith("/bff/api/workspaces"))).toEqual([
      "/bff/api/workspaces?fresh=1",
      "/bff/api/workspaces",
      "/bff/api/workspaces",
    ]);
    fireEvent.click(retry);
    await waitFor(() => expect(asked).toContain("/bff/api/workspaces/ws_1/agents"));
    expect(asked.filter((p) => p === "/bff/api/workspaces?fresh=1")).toHaveLength(2);
    expect(adapter.workspaceId()).toBe("ws_1");
    await waitFor(() => expect(screen.queryByRole("button", { name: "Try again" })).toBeNull());
  }, 15_000);
});

describe("return path sent to sign-in", () => {
  it("sends only a safe app path, the same rule the Worker applies", () => {
    const from = (value: unknown) => {
      window.history.replaceState({ usr: { from: value }, key: "k", idx: 0 }, "");
      return browserNavigator().returnPath();
    };
    expect(from("/agents?tab=all")).toBe("/agents?tab=all");
    for (const bad of ["/.//evil.example", "/%2e//evil.example", "/a/..//evil.example", "/%252e%252e/x", "//evil.example", 42]) {
      expect(from(bad)).toBe("/");
    }
  });
});

describe("session ended in the real app", () => {
  it("asks to sign in again and signs in back to the page the user was on", async () => {
    const notify = vi.fn<(r: NoticeReason) => void>();
    const bff = await mountSignedIn(
      "/agents?tab=all",
      () => Response.json({ error: { code: "session_ended", message: "" } }, { status: 401 }),
      { notify },
    );
    await waitFor(() => expect(window.location.pathname).toBe("/login"));
    expect(notify).toHaveBeenCalledWith("session_ended");
    expect(bff.adapter.getSession().status).toBe("signed-out");
    // The navigator the adapter uses reads the page the session observer recorded.
    expect(browserNavigator().returnPath()).toBe("/agents?tab=all");
  });
});
