import {
  type Availability,
  type CapabilityMap,
  type ClientMethod,
  type ConnectionState,
  createCapabilities,
  createFixtureTransport,
  createPreferences,
  DEMO_CAPABILITIES,
  type FixtureHandler,
  type GateReason,
  type Locale,
  memoryStorage,
  type Transport,
} from "@dewee/core";
import { cleanup, render } from "@testing-library/react";
import type { ComponentType } from "react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, vi } from "vitest";
import { type Platform, type Runtime, RuntimeProvider } from "../../runtime";
import { DeviceStopLane, useDeviceControl } from "../../shell/device-control";
import { useSession } from "../../shell/session";
import { demoHandlers } from "./demo";

/** Shared harness for the sharing lane's screen tests (jsdom). */
export interface SetupOptions {
  demo?: boolean;
  platform?: Platform;
  locale?: Locale;
  devices?: Availability;
  /** Session user id; the demo samples make demo-duy an owner and demo-binh a plain member. */
  user?: string;
  /** Route pattern and the URL to open, for screens that read params. */
  path?: string;
  url?: string;
  /** Transport handlers; defaults to the demo fixtures in a demo runtime and none otherwise. */
  handlers?: Partial<Record<ClientMethod, FixtureHandler>>;
  /** What the transport reports as its state; the fixture transport alone is always connected. */
  connection?: ConnectionState;
  /** Also mount the app-wide device stop lane beside the router, as the app does. */
  stopLane?: boolean;
  /** Further capability overrides, such as `desktop-grants`. */
  capabilities?: CapabilityMap;
  /** Why the server gates what is gated, for screens rendered behind the shell's gate. */
  gateReason?: GateReason;
}

export function setup(Screen: ComponentType, opts: SetupOptions = {}) {
  const { demo = true, platform = "desktop", locale = "en", devices = "dark", user = "demo-duy", path = "*", url = "/" } = opts;
  useSession.getState().setSession({ id: user, name: user }, { id: "demo-ws", name: "Nhà Sách Mây" });
  const fixture = createFixtureTransport(opts.handlers ?? (demo ? demoHandlers : {}));
  const { connection } = opts;
  const transport: Transport = connection ? { ...fixture, state: () => connection } : fixture;
  const request = vi.spyOn(transport, "request");
  const capabilities = createCapabilities({ ...DEMO_CAPABILITIES, devices, ...opts.capabilities });
  const { gateReason } = opts;
  const runtime: Runtime = {
    platform,
    demo,
    transport,
    capabilities: gateReason ? { ...capabilities, reason: () => gateReason } : capabilities,
    preferences: createPreferences(memoryStorage(), locale),
    openExternal: () => {},
  };
  render(
    <RuntimeProvider runtime={runtime}>
      <MemoryRouter initialEntries={[url]}>
        <Routes>
          <Route path={path} element={<Screen />} />
        </Routes>
      </MemoryRouter>
      {opts.stopLane && <DeviceStopLane />}
    </RuntimeProvider>,
  );
  return { request };
}

/** Text of the element an aria-describedby attribute points at. */
export function description(el: HTMLElement): string {
  const id = el.getAttribute("aria-describedby");
  return (id && document.getElementById(id)?.textContent) || "";
}

/**
 * The off-control rule: a control unavailable for a reason stays reachable
 * (not natively disabled), says aria-disabled="true", and points at a visible reason.
 */
export function isOff(el: HTMLElement): boolean {
  return el.getAttribute("aria-disabled") === "true" && !(el as HTMLButtonElement).disabled && description(el) !== "";
}

/** Native `disabled`, kept only for validation waits that have no reason to give (typed name, no partner yet). */
export const nativeDisabled = (el: HTMLElement) => (el as HTMLButtonElement).disabled;

/** Registers the per-test environment: a matchMedia stub and DOM cleanup. */
export function registerScreenTestEnv() {
  beforeEach(() => {
    window.matchMedia = vi.fn().mockReturnValue({ matches: false, addEventListener() {}, removeEventListener() {} });
    useDeviceControl.setState({ session: null, stopping: false, redacted: false, outcome: null });
  });
  afterEach(cleanup);
}
