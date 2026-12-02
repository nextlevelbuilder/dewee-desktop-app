// @vitest-environment jsdom
import { App, createRouter, endAccountOnDevice, type Runtime, SignInAdapterProvider, useSession } from "@dewee/app-core";
import { createPreferences, memoryStorage } from "@dewee/core";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { bffApp } from "./bff-app";
import { probeBff } from "./bff-runtime";
import type { TabEnvironment } from "./other-tabs";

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

describe("the web app as the entry point mounts it", () => {
  it("ends the previous account on the device when an idle tab is shown again after another tab replaced it", async () => {
    let current = { id: "u_1", email: "lan@example.com", displayName: "Lan Nguyen", csrf: "a".repeat(43) };
    const fetch: typeof globalThis.fetch = async (input) => {
      const p = String(input);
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
    const doc = Object.assign(new EventTarget(), { visibilityState: "hidden" as DocumentVisibilityState });
    const tabs: TabEnvironment = { win: new EventTarget(), doc };
    const endAccount = vi.fn(endAccountOnDevice);
    window.history.pushState(null, "", "/agents");
    render(
      <StrictMode>
        {bffApp(
          probe.bff,
          <SignInAdapterProvider adapter={probe.bff.adapter}>
            <App runtime={runtime} router={createRouter("browser")} />
          </SignInAdapterProvider>,
          { useLocale: () => "en", endAccount, tabs },
        )}
      </StrictMode>,
    );
    expect(await screen.findByText("Ledger Agent", undefined, { timeout: 5_000 })).toBeTruthy();
    // The shell's workspace menu lists the account's workspaces through the bridge.
    await waitFor(() => expect(useSession.getState().workspaces.map((w) => w.name)).toEqual(["Acme Corp"]));

    // Another tab signs Lan out and Bình in while this tab is in the background; then it is shown.
    current = { id: "u_2", email: "binh@example.com", displayName: "Bình", csrf: "b".repeat(43) };
    act(() => {
      doc.visibilityState = "visible";
      doc.dispatchEvent(new Event("visibilitychange"));
    });

    await waitFor(() =>
      expect(screen.getByRole("heading", { level: 1, name: "You're now signed in as Bình in another tab" })).toBeTruthy(),
    );
    expect(document.body.textContent).not.toMatch(/Lan|Acme|Ledger/);
    expect(endAccount).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: "u_1" }));
    // The bridge stopped first, so nothing of the account was published to the shell again.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(useSession.getState()).toMatchObject({ user: null, workspace: null, workspaces: [] });
  }, 15_000);
});
