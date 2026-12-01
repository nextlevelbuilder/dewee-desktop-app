// @vitest-environment jsdom
import { createCapabilities, createFixtureTransport, createPreferences, memoryStorage } from "@dewee/core";
import { cleanup, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { RuntimeProvider } from "../../runtime";
import { MessageList } from "./message-list";
import { parseHistory } from "./parse";
import type { ChatMessage } from "./types";

const runtime = {
  platform: "web" as const,
  demo: false,
  transport: createFixtureTransport({}),
  capabilities: createCapabilities({ chat: "live" }),
  preferences: createPreferences(memoryStorage(), "en"),
  openExternal: () => {},
};

function list(messages: ChatMessage[]): ReactNode {
  return (
    <RuntimeProvider runtime={runtime}>
      <MessageList
        messages={messages}
        run={null}
        agentName="Agent"
        names={[]}
        handlers={{}}
        onRetryRun={() => {}}
        onDismissRun={() => {}}
        label="Conversation"
      />
    </RuntimeProvider>
  );
}

describe("message list attribution in my own session", () => {
  afterEach(cleanup);

  it("shows and announces a named colleague as themselves, not as me", () => {
    const own = { meId: "me-1", ownSession: true };
    const first = parseHistory([{ id: "1", role: "user", content: "chào", timestamp: 1_700_000_000_000 }], own);
    const view = render(list(first));
    expect(screen.getByText("You")).toBeTruthy();

    const next = parseHistory(
      [
        { id: "1", role: "user", content: "chào", timestamp: 1_700_000_000_000 },
        { id: "2", role: "user", content: "Gửi báo giá giúp mình", author: { id: "other", name: "Lan" }, timestamp: 1_700_000_060_000 },
      ],
      own,
    );
    view.rerender(list(next));
    expect(next[1]?.author).toEqual({ kind: "person", name: "Lan" });
    // Her own name and avatar, never the "You" label.
    expect(screen.getAllByText("You")).toHaveLength(1);
    expect(screen.getByText("Lan")).toBeTruthy();
    expect(screen.getByText("New message from Lan: Gửi báo giá giúp mình")).toBeTruthy();
  });
});
