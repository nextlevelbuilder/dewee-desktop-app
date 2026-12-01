import {
  type CapabilityMap,
  type ClientMethod,
  createCapabilities,
  createFixtureTransport,
  createPreferences,
  type FixtureHandler,
  memoryStorage,
} from "@dewee/core";
import { act, fireEvent, render } from "@testing-library/react";
import type { ComponentType } from "react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { expect, vi } from "vitest";
import { type Runtime, RuntimeProvider } from "../../runtime";

/** Test-only: render one screen on a non-demo runtime with the given method handlers. */
export function renderScreen(
  Screen: ComponentType,
  {
    path,
    pattern = path.split("?")[0] ?? path,
    handlers = {},
    capabilities = { tasks: "live", approvals: "live" },
  }: {
    path: string;
    pattern?: string;
    handlers?: Partial<Record<ClientMethod, FixtureHandler>>;
    capabilities?: CapabilityMap;
  },
) {
  const transport = createFixtureTransport(handlers);
  const request = vi.spyOn(transport, "request");
  const runtime: Runtime = {
    platform: "web",
    demo: false,
    transport,
    capabilities: createCapabilities(capabilities),
    preferences: createPreferences(memoryStorage(), "en"),
    openExternal: () => {},
  };
  const router = createMemoryRouter([{ path: pattern, element: <Screen /> }], { initialEntries: [path] });
  const view = render(
    <RuntimeProvider runtime={runtime}>
      <RouterProvider router={router} />
    </RuntimeProvider>,
  );
  return { ...view, router, request };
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
