// @vitest-environment jsdom
import { App, createRouter, type Runtime, SignInAdapterProvider } from "@dewee/app-core";
import { createPreferences, memoryStorage } from "@dewee/core";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { browserNavigator, probeBff } from "./bff-runtime";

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

/** The real sign-in screen on the BFF parts, signed out, with the issuer the BFF reports. */
async function mountSignIn(issuer: string, issuerKind: string | undefined, locale: "en" | "vi") {
  const fetch: typeof globalThis.fetch = async (input) => {
    if (String(input) === "/bff/session") return Response.json({ signIn: "available", issuer, issuerKind, session: null, csrfToken: null });
    return Response.json({ error: { code: "not_found" } }, { status: 404 });
  };
  const probe = await probeBff({ fetch, nav: browserNavigator(), timeoutMs: 1_000 });
  if (probe.status !== "ready") throw new Error("probe");
  const runtime: Runtime = {
    platform: "web",
    demo: false,
    ...probe.bff.parts,
    preferences: createPreferences(memoryStorage(), locale),
    openExternal: () => {},
  };
  window.history.pushState(null, "", "/login");
  render(
    <SignInAdapterProvider adapter={probe.bff.adapter}>
      <App runtime={runtime} router={createRouter("browser")} />
    </SignInAdapterProvider>,
  );
}

describe("web sign-in copy follows the issuer the BFF signs in to", () => {
  it("names a self-hosted issuer and sends the person nowhere else", async () => {
    await mountSignIn("https://dewee.acme.example", "self-hosted", "en");
    expect(await screen.findByRole("button", { name: "Sign in to dewee.acme.example" })).toBeTruthy();
    expect(screen.getByText("dewee.acme.example · self-hosted Dewee server")).toBeTruthy();
    expect(screen.queryByText(/managed by dewee/)).toBeNull();
    expect(screen.queryByText(/Open your server's own web address/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Continue with Dewee" })).toBeNull();
  });

  it("names a self-hosted issuer in Vietnamese", async () => {
    await mountSignIn("https://dewee.acme.example", "self-hosted", "vi");
    expect(await screen.findByRole("button", { name: "Đăng nhập vào dewee.acme.example" })).toBeTruthy();
    expect(screen.getByText("dewee.acme.example · máy chủ Dewee tự vận hành")).toBeTruthy();
    expect(screen.queryByText(/do dewee quản lý/)).toBeNull();
    expect(screen.queryByText(/Hãy mở địa chỉ web của máy chủ đó/)).toBeNull();
  });

  it("keeps the Dewee Cloud copy for Dewee Cloud, naming the issuer's own host", async () => {
    await mountSignIn("https://app.dewee.sh", "cloud", "en");
    expect(await screen.findByRole("button", { name: "Continue with Dewee" })).toBeTruthy();
    expect(screen.getByText("app.dewee.sh · managed by dewee")).toBeTruthy();
    expect(screen.getByText(/This web app signs in only to its own server/)).toBeTruthy();
  });

  it("keeps the Dewee Cloud copy in Vietnamese, and when an older BFF does not say", async () => {
    await mountSignIn("https://app.dewee.sh", undefined, "vi");
    expect(await screen.findByRole("button", { name: "Tiếp tục với Dewee" })).toBeTruthy();
    expect(screen.getByText("app.dewee.sh · do dewee quản lý")).toBeTruthy();
  });
});
