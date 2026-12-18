/**
 * Shared setup for the mini-app panel tests: a runtime with or without a sandbox origin,
 * and the panel rendered for one pinned app. Imported by tests only, never by app code.
 */
import { createCapabilities, createFixtureTransport, createPreferences, DEMO_CAPABILITIES, memoryStorage } from "@dewee/core";
import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { render } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { vi } from "vitest";
import { type Platform, type Runtime, RuntimeProvider } from "../../../runtime";
import { type DockApp, useDock } from "../../../shell/mini-app-dock";
import { MiniAppPanel } from "../../conversation/mini-app-panel";
import type { AppViewWindowHost } from "./view-window";

/** Where the host serves the view proxy in these tests. */
export const VIEW_ORIGIN = "http://127.0.0.1:5174";

export const LICH: DockApp = { id: "lich", name: "Lịch", mono: "LỊCH", trust: "official", href: "/apps/lich" };

/** `appViewOrigin` null leaves it unset, as a host that serves no view proxy does. */
export function runtimeFor(
  demo: boolean,
  platform: Platform = "web",
  appViewOrigin: string | null = VIEW_ORIGIN,
  appViewWindow?: AppViewWindowHost,
) {
  const transport = createFixtureTransport({});
  const runtime: Runtime = {
    platform,
    demo,
    appViewOrigin: appViewOrigin ?? undefined,
    ...(appViewWindow ? { appViewWindow } : {}),
    transport,
    capabilities: createCapabilities(demo ? DEMO_CAPABILITIES : {}),
    preferences: createPreferences(memoryStorage(), "en"),
    openExternal: vi.fn(),
  };
  return { runtime, request: vi.spyOn(transport, "request") };
}

/** Hands the test the query client the panel reads through. */
function GrabClient({ onClient }: { onClient(client: QueryClient): void }) {
  onClient(useQueryClient());
  return null;
}

/** Renders the panel for `app`, pinned in the dock, under a runtime from `runtimeFor`. */
export function showPanel({
  demo = true,
  platform = "web",
  app = LICH,
  variant = "panel",
  appViewOrigin = VIEW_ORIGIN,
  appViewWindow,
}: {
  demo?: boolean;
  platform?: Platform;
  app?: DockApp;
  variant?: "panel" | "sheet";
  appViewOrigin?: string | null;
  appViewWindow?: AppViewWindowHost;
} = {}) {
  useDock.getState().setApps([app]);
  const { runtime, request } = runtimeFor(demo, platform, appViewOrigin, appViewWindow);
  const onClose = vi.fn();
  let queryClient: QueryClient | undefined;
  // One tree for the first render and every later one, so a rerender keeps the same shape
  // and React updates the panel in place instead of remounting it.
  const tree = (appId: string) => (
    <RuntimeProvider runtime={runtime}>
      <GrabClient
        onClient={(c) => {
          queryClient = c;
        }}
      />
      <MemoryRouter>
        <MiniAppPanel appId={appId} onClose={onClose} variant={variant} />
      </MemoryRouter>
    </RuntimeProvider>
  );
  const view = render(tree(app.id));
  const client = () => {
    if (!queryClient) throw new Error("no query client");
    return queryClient;
  };
  /** Shows another pinned app in the same mounted panel, as switching apps in a room does. */
  const showApp = (appId: string) => view.rerender(tree(appId));
  return { ...view, runtime, request, onClose, client, showApp };
}
