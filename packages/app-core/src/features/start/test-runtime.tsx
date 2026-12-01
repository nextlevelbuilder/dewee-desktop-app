import { createCapabilities, createFixtureTransport, createPreferences, DEMO_CAPABILITIES, type Locale, memoryStorage } from "@dewee/core";
import { render } from "@testing-library/react";
import type { ReactElement } from "react";
import { createMemoryRouter, RouterProvider } from "react-router";
import type { Platform, Runtime } from "../../runtime";
import { RuntimeProvider } from "../../runtime";

/** Test-only runtime: in-memory preferences, no network, recorded external opens. */
export function createTestRuntime(opts: { demo: boolean; platform?: Platform; locale?: Locale }) {
  const opened: string[] = [];
  const runtime: Runtime = {
    platform: opts.platform ?? "desktop",
    demo: opts.demo,
    transport: createFixtureTransport({}),
    capabilities: createCapabilities(opts.demo ? DEMO_CAPABILITIES : {}, "gated"),
    preferences: createPreferences(memoryStorage(), opts.locale ?? "en"),
    openExternal: (url) => void opened.push(url),
  };
  return { runtime, opened };
}

/** Render `element` at `path` with a memory router; other paths render a marker. */
export function renderScreen(runtime: Runtime, element: ReactElement, path = "/") {
  const router = createMemoryRouter(
    [
      { path, element },
      { path: "*", element: <output data-testid="navigated" /> },
    ],
    { initialEntries: [path] },
  );
  const view = render(
    <RuntimeProvider runtime={runtime}>
      <RouterProvider router={router} />
    </RuntimeProvider>,
  );
  return { ...view, router };
}

/** jsdom lacks matchMedia; screens read it for theme and motion preferences. */
export function stubMatchMedia(): void {
  if (typeof window.matchMedia === "function") return;
  window.matchMedia = (query: string) =>
    ({
      matches: false,
      media: query,
      onchange: null,
      addEventListener: () => {},
      removeEventListener: () => {},
      addListener: () => {},
      removeListener: () => {},
      dispatchEvent: () => false,
    }) as MediaQueryList;
}
