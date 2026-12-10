// @vitest-environment jsdom
import { createCapabilities, createFixtureTransport, createPreferences, memoryStorage } from "@dewee/core";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { useState } from "react";
import type { Blocker } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RuntimeProvider } from "../../runtime";
import { useSession } from "../../shell/session";
import { TEST_ACCOUNT } from "../start/test-runtime.test-utils";
import { LeaveGuard } from "./leave-guard";

// The router's blocker as this component last saw it. Tests keep it "blocked" after a
// proceed, as when the router's new state reaches the component a render late.
const router = vi.hoisted(() => ({ blocker: null as unknown }));
vi.mock("react-router", async (actual) => ({
  ...(await actual<typeof import("react-router")>()),
  useBlocker: () => router.blocker,
}));

/** A blocked navigation whose `proceed` throws once it has left "blocked", like the router's. */
function blockedNavigation(pathname: string) {
  let state: Blocker["state"] = "blocked";
  const proceed = vi.fn(() => {
    if (state !== "blocked") throw new Error(`Invalid blocker state transition: ${state} -> proceeding`);
    state = "proceeding";
  });
  const blocker = {
    state: "blocked",
    location: { pathname, search: "", hash: "", state: null, key: pathname },
    proceed,
    reset: vi.fn(),
  } as unknown as Blocker;
  return { blocker, proceed };
}

let setCount: (n: number) => void = () => {};
function Room() {
  const [count, set] = useState(1);
  setCount = set;
  return <LeaveGuard count={count} onDiscard={() => set(0)} />;
}

function show() {
  render(
    <RuntimeProvider
      runtime={{
        platform: "web",
        demo: false,
        transport: createFixtureTransport({}),
        capabilities: createCapabilities({}),
        preferences: createPreferences(memoryStorage(), "en"),
        openExternal: () => {},
      }}
    >
      <Room />
    </RuntimeProvider>,
  );
}

afterEach(() => {
  cleanup();
  router.blocker = null;
  useSession.getState().setSession(null, null);
});

describe("leaving with unsent messages proceeds each blocked navigation once", () => {
  it("Discard and leave proceeds once, even while the router's new state is a render behind", () => {
    useSession.getState().setSession(TEST_ACCOUNT.user, TEST_ACCOUNT.workspace);
    const first = blockedNavigation("/settings");
    router.blocker = first.blocker;
    show();
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Discard and leave" }));
    expect(first.proceed).toHaveBeenCalledTimes(1);

    // A later navigation that is blocked again still proceeds when its messages settle.
    const second = blockedNavigation("/tasks");
    act(() => {
      router.blocker = second.blocker;
      setCount(1);
    });
    act(() => setCount(0));
    expect(second.proceed).toHaveBeenCalledTimes(1);
    expect(first.proceed).toHaveBeenCalledTimes(1);
  });
});
