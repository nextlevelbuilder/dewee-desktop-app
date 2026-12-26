// @vitest-environment jsdom
import {
  createCapabilities,
  createFixtureTransport,
  createPreferences,
  DEMO_CAPABILITIES,
  type FixtureHandler,
  memoryStorage,
  RpcError,
} from "@dewee/core";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { demoHandlers } from "../../features/conversation/demo";
import { DEMO_ME } from "../../features/conversation/demo-data";
import { RuntimeProvider } from "../../runtime";
import { useSession } from "../../shell/session";
import NewRoomScreen from ".";

const Where = () => <output data-testid="path">{useLocation().pathname}</output>;

function setup(agentsList?: FixtureHandler) {
  const handlers: Record<string, FixtureHandler> = { ...demoHandlers };
  if (agentsList) handlers["agents.list"] = agentsList;
  useSession.getState().setSession({ id: DEMO_ME.id, name: DEMO_ME.name }, { id: "ws", name: "Demo" });
  return render(
    <RuntimeProvider
      runtime={{
        platform: "web",
        demo: true,
        transport: createFixtureTransport(handlers),
        capabilities: createCapabilities(DEMO_CAPABILITIES),
        preferences: createPreferences(memoryStorage(), "en"),
        openExternal: () => {},
      }}
    >
      <MemoryRouter initialEntries={["/chat/new"]}>
        <NewRoomScreen />
        <Where />
      </MemoryRouter>
    </RuntimeProvider>,
  );
}

const flush = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

describe("new room agents", () => {
  beforeEach(() => vi.useFakeTimers({ shouldAdvanceTime: true }));
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("keeps the agents notice and its Try again in place, busy, until the retry answers", async () => {
    let answer: ((v: unknown) => void) | null = null;
    let hang = false;
    setup(() => {
      if (!hang) throw new Error("socket closed");
      return new Promise((resolve) => {
        answer = resolve;
      });
    });
    await flush(3_000);
    expect(await screen.findByText("Couldn't load agents. Dewee didn't answer. Check your connection, then try again.")).toBeTruthy();
    hang = true;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await flush(50);
    expect(answer).not.toBeNull();
    expect(screen.getByText("Couldn't load agents. Dewee didn't answer. Check your connection, then try again.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Try again" }).getAttribute("aria-disabled")).toBe("true");
    expect(screen.queryByText("Loading agents…")).toBeNull();
    await act(async () => answer?.({ agents: [{ id: "quote", displayName: "Quote Agent" }] }));
    await flush(50);
    expect(await screen.findByText("Quote Agent")).toBeTruthy();
    expect(screen.queryByText(/^Couldn't load agents\./)).toBeNull();
  });

  it("offers no Try again when the server cannot list agents", async () => {
    // No `agents.list` handler: the server refuses the method, so retrying would not help.
    setup();
    await flush(3_000);
    expect(await screen.findByText(/^Couldn't load agents\./)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });

  it("asks a signed-out person to sign in again instead of offering a Try again", async () => {
    setup(() => {
      throw new RpcError({ code: "IDENTITY_REQUIRED", message: "sign in" });
    });
    await flush(50);
    expect(await screen.findByRole("link", { name: "Sign in" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });
});

describe("new room and input methods", () => {
  afterEach(cleanup);
  // The two ways browsers mark a key that belongs to an input method; WebKit uses only the code.
  const MARKS = [{ isComposing: true }, { keyCode: 229 }];

  it("stays on the form for the Escape that cancels a word in the room name", async () => {
    setup();
    const name = await screen.findByRole("textbox", { name: /^Name/ });
    for (const mark of MARKS) fireEvent.keyDown(name, { key: "Escape", ...mark });
    expect(screen.getByTestId("path").textContent).toBe("/chat/new");
    fireEvent.keyDown(name, { key: "Escape" });
    expect(screen.getByTestId("path").textContent).toBe("/chat");
  });

  it("does not pick, move or close for keys that belong to a word being typed in the people field", async () => {
    setup();
    const people = await screen.findByRole("combobox");
    fireEvent.focus(people);
    const first = people.getAttribute("aria-activedescendant");
    const added = () => screen.queryAllByRole("button", { name: /^Remove / }).length;
    const before = added();
    for (const mark of MARKS) for (const key of ["ArrowDown", "Enter", "Escape"]) fireEvent.keyDown(people, { key, ...mark });
    expect(people.getAttribute("aria-expanded")).toBe("true");
    expect(people.getAttribute("aria-activedescendant")).toBe(first);
    expect(added()).toBe(before);
    fireEvent.keyDown(people, { key: "Enter" });
    expect(added()).toBe(before + 1);
    // Android can mark any key, so Backspace in the empty field still removes the last person.
    fireEvent.keyDown(people, { key: "Backspace", keyCode: 229 });
    expect(added()).toBe(before);
  });
});
