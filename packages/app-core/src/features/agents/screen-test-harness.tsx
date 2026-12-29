import {
  type CapabilityMap,
  type ClientMethod,
  type ConnectionState,
  createCapabilities,
  createFixtureTransport,
  createPreferences,
  DEMO_CAPABILITIES,
  Emitter,
  type FeatureId,
  type FixtureHandler,
  type GateReason,
  type Locale,
  memoryStorage,
  RpcError,
  type Transport,
} from "@dewee/core";
import { fireEvent, render } from "@testing-library/react";
import type { ReactElement } from "react";
import { MemoryRouter, Route, Routes } from "react-router";
import { expect, vi } from "vitest";
import { type Runtime, RuntimeProvider } from "../../runtime";

/**
 * Test-only harness for the agent, knowledge, usage and workbench screens:
 * renders a screen against the fixture transport with the given handlers and
 * records every request. Imported by tests only, never by app code.
 */
export type Handlers = Partial<Record<ClientMethod, FixtureHandler>>;

export function rejectWith(code: string, retryable?: boolean, retryAfterMs?: number): FixtureHandler {
  return () => {
    throw new RpcError({ code, message: code, retryable, retryAfterMs });
  };
}

export function renderScreen(
  element: ReactElement,
  {
    demo = false,
    handlers = {},
    path = "/",
    route = "*",
    wrap = (t) => t,
    capabilities = DEMO_CAPABILITIES,
    reasons,
    refresh,
    openExternal = () => {},
    locale = "en",
  }: {
    /** The interface language the screen renders in. */
    locale?: Locale;
    /** What opening a link outside the app does; nothing unless a test records it. */
    openExternal?: (url: string) => void;
    demo?: boolean;
    /** The capability map the screen reads; the demo map unless a test needs an id `live`. */
    capabilities?: CapabilityMap;
    /** Why a feature of `capabilities` is not live, as a server-read map says; a fixed map says nothing. */
    reasons?: Partial<Record<FeatureId, GateReason>>;
    handlers?: Handlers;
    /** The map's re-read, where a test watches that a screen leaves it to the host. */
    refresh?: () => void;
    path?: string;
    route?: string;
    /** Wraps the transport the screen uses, as the app wraps it with `withAppStatus`. */
    wrap?: (transport: Transport) => Transport;
  },
) {
  // The fixture transport is always connected; tests move this one between states.
  const fixture = createFixtureTransport(handlers);
  const states = new Emitter<ConnectionState>();
  let connection: ConnectionState = "connected";
  const transport: Transport = { ...fixture, state: () => connection, onState: (l) => states.on(l) };
  const setConnection = (next: ConnectionState) => {
    connection = next;
    states.emit(next);
  };
  const request = vi.spyOn(transport, "request");
  const runtime: Runtime = {
    platform: "web",
    demo,
    transport: wrap(transport),
    capabilities: {
      ...createCapabilities(capabilities),
      ...(reasons ? { reason: (id: FeatureId) => reasons[id] } : {}),
      ...(refresh ? { refresh } : {}),
    },
    preferences: createPreferences(memoryStorage(), locale),
    openExternal,
  };
  const view = render(
    <RuntimeProvider runtime={runtime}>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path={route} element={element} />
        </Routes>
      </MemoryRouter>
    </RuntimeProvider>,
  );
  return { request, view, transport, setConnection };
}

/**
 * A switched-off control must be reachable by keyboard, carry its reason, and
 * do nothing when activated: no request is sent and nothing else changes.
 */
export function expectSwitchedOff(control: HTMLElement, request: { mock: { calls: unknown[][] } }) {
  expect(control.getAttribute("aria-disabled")).toBe("true");
  const reasonIds = (control.getAttribute("aria-describedby") ?? "").split(/\s+/).filter(Boolean);
  expect(reasonIds.length).toBeGreaterThan(0);
  for (const id of reasonIds) expect(document.getElementById(id)?.textContent?.trim()).toBeTruthy();
  control.focus();
  expect(document.activeElement).toBe(control);
  const before = request.mock.calls.length;
  const html = document.body.innerHTML;
  fireEvent.click(control);
  fireEvent.keyDown(control, { key: "Enter" });
  fireEvent.keyDown(control, { key: " " });
  if (control instanceof HTMLInputElement || control instanceof HTMLTextAreaElement) {
    expect(control.readOnly).toBe(true);
    fireEvent.keyDown(control, { key: "a" });
    expect(control.value).toBe("");
  }
  expect(request.mock.calls.length).toBe(before);
  expect(document.body.innerHTML).toBe(html);
}
