// @vitest-environment jsdom
import { createCapabilities, createFixtureTransport, createPreferences, memoryStorage } from "@dewee/core";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { RuntimeProvider } from "../../runtime";
import conversationCss from "./conversation.css?raw";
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

function list(messages: ChatMessage[], handlers: MessageHandlers = {}, compact = false): ReactNode {
  return (
    <RuntimeProvider runtime={runtime}>
      <MessageList
        messages={messages}
        compact={compact}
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
});

describe("density", () => {
  afterEach(cleanup);

  it("spaces messages with the density token, so Compact tightens the conversation", () => {
    const view = render(list([{ id: "a", author: { kind: "me", name: "Duy" }, text: "chào" }]));
    const log = view.container.querySelector(".cv-list > ol") as HTMLElement;
    expect(log.style.gap).toBe("var(--space-message)");
  });

  it("spaces the narrow layout with the tight density token", () => {
    const view = render(list([{ id: "a", author: { kind: "me", name: "Duy" }, text: "chào" }], {}, true));
    const log = view.container.querySelector(".cv-list > ol") as HTMLElement;
    expect(log.style.gap).toBe("var(--space-message-tight)");
  });

  it("spaces the conversation column with the same token", () => {
    const rule = /\n\.cv-list \{([^}]*)\}/.exec(conversationCss)?.[1] ?? "";
    expect(rule).toContain("gap: var(--space-message);");
    expect(rule).not.toMatch(/gap:\s*\d/);
  });
});
