// @vitest-environment jsdom
import {
  ClientError,
  createCapabilities,
  createFixtureTransport,
  createPreferences,
  type FixtureHandler,
  memoryStorage,
  RpcError,
} from "@dewee/core";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, describe, expect, it } from "vitest";
import { RoomSidebar } from "../../features/conversation/room-sidebar";
import { RuntimeProvider } from "../../runtime";
import { useSession } from "../../shell/session";
import NewConversationScreen from ".";

const AGENTS = {
  agents: [
    { id: "super-agent", name: "Super Agent" },
    { id: "writer", name: "Writer" },
  ],
};
const NEW_KEY = "agent:writer:app:direct:me-1-abc";

function renderAt(path: string, element: ReactNode, handlers: Record<string, FixtureHandler>, demo = false) {
  useSession.getState().setSession({ id: "me-1", name: "Duy" }, { id: "ws-live", name: "Live" });
  const router = createMemoryRouter(
    [
      { path: "/chat/new", element },
      { path: "/chat/:roomId?", element: <p>conversation open</p> },
      { path: "/rooms/new", element: <p>sample room form</p> },
    ],
    { initialEntries: [path] },
  );
  render(
    <RuntimeProvider
      runtime={{
        platform: "web",
        demo,
        transport: createFixtureTransport(handlers),
        capabilities: createCapabilities({ chat: "live" }),
        preferences: createPreferences(memoryStorage(), "en"),
        openExternal: () => {},
      }}
    >
      <RouterProvider router={router} />
    </RuntimeProvider>,
  );
  return router;
}

const sidebar = (
  <RoomSidebar
    title="Conversations"
    entries={[]}
    status="success"
    onRetry={() => {}}
    agents={[]}
    agentsStatus="success"
    onRetryAgents={() => {}}
  />
);

describe("the conversations list's [+]", () => {
  afterEach(cleanup);

  it("starts a new conversation in a live build, never the rooms form a server may not offer", () => {
    renderAt("/chat/new", sidebar, {});
    expect(screen.getByRole("link", { name: "New conversation" }).getAttribute("href")).toBe("/chat/new");
    expect(screen.queryByRole("link", { name: "New room" })).toBeNull();
  });

  it("keeps creating sample rooms in a demo build", () => {
    renderAt("/chat/new", sidebar, {}, true);
    expect(screen.getByRole("link", { name: "New room" }).getAttribute("href")).toBe("/rooms/new");
  });
});

describe("a new conversation", () => {
  afterEach(cleanup);

  it("sends the first message without a key and opens the conversation the server made", async () => {
    const sends: unknown[] = [];
    const router = renderAt("/chat/new", <NewConversationScreen />, {
      "agents.list": () => AGENTS,
      "chat.send": (p) => {
        sends.push(p);
        return { runId: "r1", sessionKey: NEW_KEY };
      },
    });
    fireEvent.change(await screen.findByRole("combobox", { name: "Agent" }), { target: { value: "writer" } });
    fireEvent.change(screen.getByRole("textbox", { name: "Message" }), { target: { value: "  Draft a launch post  " } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await screen.findByText("conversation open");
    expect(sends).toEqual([{ agentId: "writer", message: "Draft a launch post", stream: true }]);
    expect(router.state.location.pathname).toBe(`/chat/${encodeURIComponent(NEW_KEY)}`);
  });

  it("keeps the message and says why when the server refuses it", async () => {
    renderAt("/chat/new", <NewConversationScreen />, {
      "agents.list": () => AGENTS,
      "chat.send": () => {
        throw new RpcError({ code: "PERMISSION_DENIED", message: "server words" });
      },
    });
    fireEvent.change(await screen.findByRole("textbox", { name: "Message" }), { target: { value: "Hi" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toMatch(/^The conversation didn't start: /);
    expect(alert.textContent).not.toContain("server words");
    expect((screen.getByRole("textbox", { name: "Message" }) as HTMLTextAreaElement).value).toBe("Hi");
  });

  it("asks the person to check the list when the outcome is unknown", async () => {
    renderAt("/chat/new", <NewConversationScreen />, {
      "agents.list": () => AGENTS,
      "chat.send": () => {
        throw new ClientError("closed-early", { code: "UNAVAILABLE", message: "closed" });
      },
    });
    fireEvent.change(await screen.findByRole("textbox", { name: "Message" }), { target: { value: "Hi" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect((await screen.findByRole("alert")).textContent).toContain("couldn't confirm");
    expect(screen.getByRole("link", { name: "Open Conversations" }).getAttribute("href")).toBe("/chat");
  });

  it("says when no agent is available instead of an empty form", async () => {
    renderAt("/chat/new", <NewConversationScreen />, { "agents.list": () => ({ agents: [] }) });
    expect(await screen.findByText(/No agent is available/)).toBeTruthy();
    expect(screen.queryByRole("textbox")).toBeNull();
  });

  it("sends a demo build to its sample rooms", async () => {
    renderAt("/chat/new", <NewConversationScreen />, {}, true);
    expect(await screen.findByText("sample room form")).toBeTruthy();
  });
});
