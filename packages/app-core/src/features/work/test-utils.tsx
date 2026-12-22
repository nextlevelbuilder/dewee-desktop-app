import {
  type CapabilityMap,
  type ClientMethod,
  createCapabilities,
  createFixtureTransport,
  createPreferences,
  type FeatureId,
  type FixtureHandler,
  type GateReason,
  type Locale,
  memoryStorage,
} from "@dewee/core";
import { act, fireEvent, render } from "@testing-library/react";
import { type ComponentType, StrictMode } from "react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { expect, vi } from "vitest";
import { type Runtime, RuntimeProvider } from "../../runtime";
import { useSession } from "../../shell/session";
import { type SignInAdapter, SignInAdapterProvider } from "../start/sign-in-adapter";

/** The signed-in identity work screens get when a test sets none: work data is read only for a signed-in session. */
export const WORK_TEST_USER = { id: "u-work", name: "Lan" };
export const WORK_TEST_WORKSPACE = { id: "ws-work", name: "Workspace" };

/**
 * Test-only: render one screen on a runtime with the given method handlers (not a demo unless `demo`).
 * `state` is the history state of the first entry, such as a review link's stamp.
 * `reasons` says why a gated feature is off, as a server-read map does.
 * `signedOut` leaves the session without an identity; `adapter` is the host's sign-in
 * adapter, if any; `strict` renders in StrictMode, as both apps do. `demo` marks the runtime as a demo,
 * whose simulated sign-in adapter stays loading in tests. `locale` is the UI language, English unless set.
 */
export function renderScreen(
  Screen: ComponentType,
  {
    path,
    pattern = path.split("?")[0] ?? path,
    handlers = {},
    capabilities = { tasks: "live", "team-tasks": "live", "task-stop": "live", approvals: "live" },
    reasons,
    state,
    signedOut = false,
    adapter,
    strict = false,
    demo = false,
    locale = "en",
  }: {
    path: string;
    pattern?: string;
    handlers?: Partial<Record<ClientMethod, FixtureHandler>>;
    capabilities?: CapabilityMap;
    reasons?: Partial<Record<FeatureId, GateReason>>;
    state?: unknown;
    signedOut?: boolean;
    adapter?: SignInAdapter;
    strict?: boolean;
    demo?: boolean;
    locale?: Locale;
  },
) {
  if (signedOut) useSession.getState().setSession(null, null);
  else if (!useSession.getState().user) useSession.getState().setSession(WORK_TEST_USER, WORK_TEST_WORKSPACE);
  const transport = createFixtureTransport(handlers);
  const request = vi.spyOn(transport, "request");
  const runtime: Runtime = {
    platform: "web",
    demo,
    transport,
    capabilities: { ...createCapabilities(capabilities), ...(reasons ? { reason: (id: FeatureId) => reasons[id] } : {}) },
    preferences: createPreferences(memoryStorage(), locale),
    openExternal: () => {},
  };
  const q = path.indexOf("?");
  const pathname = q === -1 ? path : path.slice(0, q);
  const search = q === -1 ? "" : path.slice(q);
  const router = createMemoryRouter([{ path: pattern, element: <Screen /> }], { initialEntries: [{ pathname, search, state }] });
  const routed = <RouterProvider router={router} />;
  const app = (
    <RuntimeProvider runtime={runtime}>
      {adapter ? <SignInAdapterProvider adapter={adapter}>{routed}</SignInAdapterProvider> : routed}
    </RuntimeProvider>
  );
  const view = render(strict ? <StrictMode>{app}</StrictMode> : app);
  return { ...view, router, request, transport };
}

/**
 * A control that is off for a reason: focusable, announced as disabled, described
 * by visible text containing `reason`, and inert when activated.
 */
export function expectBlocked(control: HTMLElement, reason: RegExp | string, request?: { mock: { calls: unknown[] } }) {
  expect(control.getAttribute("aria-disabled")).toBe("true");
  expect((control as HTMLButtonElement).disabled ?? false).toBe(false);
  control.focus();
  expect(document.activeElement).toBe(control);
  const describedBy = control.getAttribute("aria-describedby") ?? "";
  const text = describedBy
    .split(" ")
    .map((id) => document.getElementById(id)?.textContent ?? "")
    .join(" ");
  if (typeof reason === "string") expect(text).toContain(reason);
  else expect(text).toMatch(reason);
  const before = request?.mock.calls.length ?? 0;
  act(() => {
    fireEvent.click(control);
  });
  if (request) expect(request.mock.calls.length).toBe(before);
}
