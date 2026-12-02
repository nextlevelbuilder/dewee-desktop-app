// @vitest-environment jsdom
import {
  createCapabilities,
  createFixtureTransport,
  createPreferences,
  type FixtureHandler,
  memoryStorage,
  type Transport,
} from "@dewee/core";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, describe, expect, it } from "vitest";
import { RuntimeProvider } from "../../runtime";
import { useSession } from "../../shell/session";
import { SignInAdapterProvider } from "../start/sign-in-adapter";
import { createFakeAdapter, TEST_ACCOUNT } from "../start/test-runtime.test-utils";
import { ChatRoom } from "./room";
import { discardUnsettled, unsettledCount } from "./unsettled";

const handlers: Record<string, FixtureHandler> = {
  "sessions.list": () => ({
    sessions: [
      { key: "s-1", agentId: "quote", label: "Supplier quotes" },
      { key: "s-2", agentId: "quote", label: "Stock check" },
    ],
  }),
  "agents.list": () => ({ agents: [{ id: "quote", displayName: "Quote Agent" }] }),
  "chat.history": () => ({ messages: [] }),
};

/** The live room in a data router, offline so a new message waits on this device. */
function setup({ verified }: { verified: boolean }) {
  const base = createFixtureTransport(handlers);
  const transport: Transport = { ...base, state: () => "offline", onState: () => () => {} };
  useSession.getState().setSession(TEST_ACCOUNT.user, TEST_ACCOUNT.workspace);
  const router = createMemoryRouter(
    [
      { path: "/chat/:roomId?", element: <ChatRoom /> },
      { path: "*", element: <output data-testid="elsewhere" /> },
    ],
    { initialEntries: ["/chat/s-1"] },
  );
  let app: ReactNode = (
    <RuntimeProvider
      runtime={{
        platform: "web",
        demo: false,
        transport,
        capabilities: createCapabilities({ chat: "live" }),
        preferences: createPreferences(memoryStorage(), "en"),
        openExternal: () => {},
      }}
    >
      <RouterProvider router={router} />
    </RuntimeProvider>
  );
  if (verified) {
    const fake = createFakeAdapter({}, { status: "signed-in", account: TEST_ACCOUNT });
    app = <SignInAdapterProvider adapter={fake.adapter}>{app}</SignInAdapterProvider>;
  }
  render(app);
  return router;
}

async function sendOne(text: string) {
  const box = await screen.findByRole("textbox", { name: "Message" });
  fireEvent.change(box, { target: { value: text } });
  fireEvent.keyDown(box, { key: "Enter" });
  expect(await screen.findByText(text)).toBeTruthy();
  expect(screen.getByText("Waiting on this device · sends when you're back online")).toBeTruthy();
}

const go = (router: ReturnType<typeof setup>, to: string) => act(() => router.navigate(to));

afterEach(() => {
  cleanup();
  discardUnsettled();
  useSession.getState().setSession(null, null);
});

describe("leaving a conversation with unsent messages", () => {
  it("asks first without a verified identity; Stay keeps them, Discard is the only way they go", async () => {
    const router = setup({ verified: false });
    await sendOne("chưa gửi");

    // A mini-app beside the conversation is not leaving it.
    await go(router, "/chat/s-1?app=kho");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(router.state.location.search).toBe("?app=kho");

    await go(router, "/chat/s-2");
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(/Unsent messages in this conversation: 1\./)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Stay" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(router.state.location.pathname).toBe("/chat/s-1");
    expect(screen.getByText("chưa gửi")).toBeTruthy();
    expect(unsettledCount()).toBe(1);

    // Another page (a workspace switch goes through sign-in, also a page) asks the same way.
    await go(router, "/settings");
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Discard and leave" }));
    await waitFor(() => expect(screen.getByTestId("elsewhere")).toBeTruthy());
    expect(unsettledCount()).toBe(0);

    // Gone for good: coming back shows nothing, and nothing asks again.
    await go(router, "/chat/s-1");
    await waitFor(() => expect(screen.getByRole("heading", { name: "Supplier quotes" })).toBeTruthy());
    expect(screen.queryByText("chưa gửi")).toBeNull();
  });

  it("does not ask under a verified identity, because the messages are kept", async () => {
    const router = setup({ verified: true });
    await sendOne("giữ lại");

    await go(router, "/chat/s-2");
    await waitFor(() => expect(screen.getByRole("heading", { name: "Stock check" })).toBeTruthy());
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByText("giữ lại")).toBeNull();
    expect(unsettledCount()).toBe(1);

    await go(router, "/chat/s-1");
    expect(await screen.findByText("giữ lại")).toBeTruthy();
    expect(screen.getByText("Waiting on this device · sends when you're back online")).toBeTruthy();
  });
});
