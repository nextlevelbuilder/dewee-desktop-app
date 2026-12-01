import {
  type ClientMethod,
  createCapabilities,
  createFixtureTransport,
  createPreferences,
  DEMO_CAPABILITIES,
  type FixtureHandler,
  memoryStorage,
  RpcError,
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
  { demo = false, handlers = {}, path = "/", route = "*" }: { demo?: boolean; handlers?: Handlers; path?: string; route?: string },
) {
  const transport = createFixtureTransport(handlers);
  const request = vi.spyOn(transport, "request");
  const runtime: Runtime = {
    platform: "web",
    demo,
    transport,
    capabilities: createCapabilities(DEMO_CAPABILITIES),
    preferences: createPreferences(memoryStorage(), "en"),
    openExternal: () => {},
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
  return { request, view, transport };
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
