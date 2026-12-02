// @vitest-environment jsdom
import { createCapabilities, createFixtureTransport, createPreferences, memoryStorage } from "@dewee/core";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { RuntimeProvider } from "../../runtime";
import type { MessageHandlers } from "./message-item";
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

function list(messages: ChatMessage[], handlers: MessageHandlers = {}): ReactNode {
  return (
    <RuntimeProvider runtime={runtime}>
      <MessageList
        messages={messages}
        run={null}
        agentName="Agent"
        names={[]}
        handlers={handlers}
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

describe("delivery states", () => {
  afterEach(cleanup);

  it("marks a message it couldn't confirm and lets the user check it", () => {
    const retried: string[] = [];
    render(
      list([{ id: "x", author: { kind: "me", name: "Duy" }, text: "báo giá", delivery: "unknown", unconfirmed: true }], {
        onRetry: (id) => retried.push(id),
        onDiscard: () => {},
      }),
    );
    const alert = screen.getByRole("alert");
    expect(alert.textContent).toContain("Couldn't confirm");
    expect(alert.textContent).toContain("It may already be in the conversation.");
    fireEvent.click(screen.getByRole("button", { name: "Check and retry" }));
    expect(retried).toEqual(["x"]);
  });

  it("keeps Retry inert, with the time left, until a rate limit's wait is over", () => {
    const retried: string[] = [];
    const failed = (retryAt: number): ChatMessage => ({
      id: "x",
      author: { kind: "me", name: "Duy" },
      text: "báo giá",
      delivery: "failed",
      failure: { retryable: true, retryAt },
    });
    const { rerender } = render(list([failed(Date.now() + 5_000)], { onRetry: (id) => retried.push(id) }));
    const retry = screen.getByRole("button", { name: "Retry" });
    expect(retry.getAttribute("aria-disabled")).toBe("true");
    expect(screen.getByText("You can try again in 5 s.")).toBeTruthy();
    fireEvent.click(retry);
    expect(retried).toEqual([]);
    rerender(list([failed(Date.now() - 1)], { onRetry: (id) => retried.push(id) }));
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(retried).toEqual(["x"]);
  });
});
