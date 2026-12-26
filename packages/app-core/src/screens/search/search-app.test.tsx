// @vitest-environment jsdom
import { createCapabilities, createFixtureTransport, createPreferences, memoryStorage } from "@dewee/core";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createMemoryRouter } from "react-router";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { App, buildRoutes } from "../../app";
import { SignInAdapterProvider } from "../../features/start/sign-in-adapter";
import { createFakeAdapter, stubMatchMedia, TEST_ACCOUNT } from "../../features/start/test-runtime.test-utils";
import type { Runtime } from "../../runtime";
import { useSession } from "../../shell/session";

const AGENT = { id: "uuid-agent", kind: "agent", title: [{ text: "Quotes helper", match: true }], open: { agent_key: "quotes" } };

/** The real route tree and app root, signed in, on a server that offers search. */
function app(path: string) {
  const fake = createFakeAdapter({}, { status: "signed-in", account: TEST_ACCOUNT });
  const transport = createFixtureTransport({
    "search.query": () => ({ sections: [{ scope: "agents", status: "ok", total: 1, total_capped: false, results: [AGENT] }] }),
    "agents.list": () => ({ agents: [{ id: "quotes", name: "Quotes helper" }] }),
  });
  const request = vi.spyOn(transport, "request");
  const runtime: Runtime = {
    platform: "web",
    demo: false,
    transport,
    capabilities: createCapabilities({ search: "live", chat: "live" }, "gated"),
    preferences: createPreferences(memoryStorage(), "en"),
    openExternal: () => {},
  };
  const router = createMemoryRouter(buildRoutes(), { initialEntries: [path] });
  render(
    <SignInAdapterProvider adapter={fake.adapter}>
      <App runtime={runtime} router={router} />
    </SignInAdapterProvider>,
  );
  return { fake, router, searches: () => request.mock.calls.filter(([method]) => method === "search.query").length };
}

/** Presses `key` on whatever has focus, as a keyboard does. */
const press = (key: string, init = {}) => fireEvent.keyDown(document.activeElement ?? document.body, { key, ...init });

beforeAll(stubMatchMedia);
afterEach(() => {
  cleanup();
  useSession.getState().setSession(null, null);
});

describe("workspace search in the app", () => {
  it("goes from the palette to an opened result with the keyboard alone", async () => {
    const { router } = app("/");
    await screen.findByRole("main");
    press("k", { ctrlKey: true });
    const palette = await screen.findByRole("combobox");
    expect(document.activeElement).toBe(palette);
    // Typing goes to the focused box.
    fireEvent.change(document.activeElement as HTMLElement, { target: { value: "quotes" } });
    press("Enter");
    const box = await screen.findByRole("searchbox");
    expect(router.state.location.search).toBe("?q=quotes");
    // The screen moves focus in an effect, which can run a moment after the box is found.
    await waitFor(() => expect(document.activeElement).toBe(box));
    const result = await screen.findByRole("link", { name: /^Quotes helper/ });
    expect(result.getAttribute("aria-current")).toBe("true");
    press("Enter");
    expect(router.state.location.pathname).toBe("/agents/quotes");
  });

  it("takes results off the screen when the person signs out, and searches nothing more", async () => {
    const { router, searches } = app("/search?q=quotes");
    await screen.findByRole("link", { name: /^Quotes helper/ });
    const sent = searches();
    fireEvent.click(screen.getByRole("button", { name: "Account: Lan, signed in" }));
    await act(async () => fireEvent.click(screen.getByRole("menuitem", { name: "Sign out" })));
    expect(router.state.location.pathname).toBe("/login");
    expect(document.body.textContent).not.toContain("Quotes helper");
    expect(searches()).toBe(sent);
  });

  it("takes results off the screen when the host ends the session", async () => {
    const { fake } = app("/search?q=quotes");
    await screen.findByRole("link", { name: /^Quotes helper/ });
    await act(async () => fake.setSession({ status: "signed-out" }));
    expect(document.body.textContent).not.toContain("Quotes helper");
  });
});
