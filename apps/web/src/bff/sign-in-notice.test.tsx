// @vitest-environment jsdom
import { App, createRouter, type Runtime, SignInAdapterProvider } from "@dewee/app-core";
import { createPreferences, memoryStorage } from "@dewee/core";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { probeBff } from "./bff-runtime";
import { BootScreen, SignInNoticeBanner } from "./boot-screen";
import { describeNotice, NOTICE_REASONS, NoticeStore, takeSignInReason } from "./sign-in-notice";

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
});

describe("new conversation on the web", () => {
  it("shows an honest unavailable state instead of a form that cannot work", async () => {
    const fetch: typeof globalThis.fetch = async (input) => {
      const path = String(input);
      if (path === "/bff/session")
        return Response.json({
          signIn: "available",
          issuer: "https://issuer.example",
          session: { user: { id: "u_1", email: "an@example.com", displayName: "An" }, expiresAt: "" },
          csrfToken: "c".repeat(43),
        });
      if (path === "/bff/api/workspaces") return Response.json({ workspaces: [{ id: "ws_1", name: "Acme", status: "active" }] });
      return Response.json({ agents: [], sessions: [] });
    };
    const probe = await probeBff({ fetch, nav: { assign: () => {}, returnPath: () => "/" }, timeoutMs: 1_000 });
    if (probe.status !== "ready") throw new Error("probe");
    const runtime: Runtime = {
      platform: "web",
      demo: false,
      ...probe.bff.parts,
      preferences: createPreferences(memoryStorage(), "en"),
      openExternal: () => {},
    };
    window.history.pushState(null, "", "/rooms/new");
    render(
      <SignInAdapterProvider adapter={probe.bff.adapter}>
        <App runtime={runtime} router={createRouter("browser")} />
      </SignInAdapterProvider>,
    );
    expect(await screen.findByText("Not available on this server")).toBeTruthy();
    expect(window.location.pathname).toBe("/rooms/new");
  });
});
