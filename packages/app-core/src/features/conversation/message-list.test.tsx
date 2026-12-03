// @vitest-environment jsdom
import { createCapabilities, createFixtureTransport, createPreferences, memoryStorage } from "@dewee/core";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { RuntimeProvider } from "../../runtime";
import conversationCss from "./conversation.css?raw";
import type { TurnRefusal } from "./errors";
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

function list(
  messages: ChatMessage[],
  handlers: MessageHandlers = {},
  { compact = false, locale = "en" }: { compact?: boolean; locale?: "en" | "vi" } = {},
): ReactNode {
  return (
    <RuntimeProvider runtime={locale === "en" ? runtime : { ...runtime, preferences: createPreferences(memoryStorage(), locale) }}>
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

  it("keeps Check and retry inert, with the time left, while a rate limit left the outcome unknown", () => {
    const checked: string[] = [];
    const unknown = (retryAt: number): ChatMessage => ({
      id: "x",
      author: { kind: "me", name: "Duy" },
      text: "báo giá",
      delivery: "unknown",
      failure: { retryable: true, retryAt },
    });
    const { rerender } = render(list([unknown(Date.now() + 30_000)], { onRetry: (id) => checked.push(id) }));
    const check = screen.getByRole("button", { name: "Check and retry" });
    expect(check.getAttribute("aria-disabled")).toBe("true");
    expect(document.getElementById(check.getAttribute("aria-describedby") ?? "")?.textContent).toBe("You can try again in 30 s.");
    expect(screen.getByRole("alert").textContent).toContain("Not confirmed yet");
    fireEvent.click(check);
    expect(checked).toEqual([]);
    rerender(list([unknown(Date.now() - 1)], { onRetry: (id) => checked.push(id) }));
    expect(screen.getByRole("button", { name: "Check and retry" }).getAttribute("aria-disabled")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Check and retry" }));
    expect(checked).toEqual(["x"]);
  });

  it("explains a refusal this client wrote in the person's language", () => {
    const refused: ChatMessage = {
      id: "x",
      author: { kind: "me", name: "Duy" },
      text: "báo giá",
      delivery: "failed",
      failure: { retryable: false, clientReason: "new-conversation-unavailable" },
    };
    render(list([refused], {}, { locale: "vi" }));
    const alert = screen.getByRole("alert");
    expect(alert.textContent).toContain("Không được chấp nhận: Dewee Chat trên web chưa hỗ trợ bắt đầu cuộc trò chuyện mới.");
    expect(alert.textContent).not.toMatch(/Starting a new conversation/);
  });
});

describe("a turn the server refused", () => {
  afterEach(cleanup);

  const copies: Record<TurnRefusal, { en: string; vi: string }> = {
    "signed-out": { en: "You're signed out", vi: "Bạn đã bị đăng xuất" },
    denied: { en: "You don't have permission to send this", vi: "Bạn không có quyền gửi tin nhắn này" },
    "not-member": {
      en: "You're no longer a member of this workspace",
      vi: "Bạn không còn là thành viên của không gian làm việc này",
    },
    "not-found": { en: "This conversation or agent no longer exists", vi: "Cuộc trò chuyện hoặc agent này không còn tồn tại" },
    unsupported: { en: "This server doesn't support sending this", vi: "Máy chủ này không hỗ trợ gửi tin nhắn này" },
    outdated: {
      en: "Dewee Chat was updated. Reload the page to continue",
      vi: "Dewee Chat đã được cập nhật. Hãy tải lại trang để tiếp tục",
    },
    invalid: { en: "Dewee couldn't take this message as written", vi: "Dewee không nhận được tin nhắn này như đã viết" },
    "rate-limited": { en: "Too many messages for now", vi: "Đang có quá nhiều tin nhắn, hãy chờ một chút" },
  };
  for (const refused of Object.keys(copies) as TurnRefusal[]) {
    for (const locale of ["en", "vi"] as const) {
      it(`explains ${refused} in the app's words in ${locale}`, () => {
        const message: ChatMessage = {
          id: "x",
          author: { kind: "me", name: "Duy" },
          text: "báo giá",
          delivery: "failed",
          failure: { retryable: false, refused },
        };
        render(list([message], { onRetry: () => {}, onDiscard: () => {} }, { locale }));
        const notAccepted = locale === "en" ? "Not accepted" : "Không được chấp nhận";
        // The whole line, so other words, the server's included, fail.
        expect(within(screen.getByRole("alert")).getByText(`${notAccepted}: ${copies[refused][locale]}`)).toBeTruthy();
      });
    }
  }

  it("says nothing more than Not accepted when it has no reason to give", () => {
    const message: ChatMessage = {
      id: "x",
      author: { kind: "me", name: "Duy" },
      text: "báo giá",
      delivery: "failed",
      failure: { retryable: false },
    };
    render(list([message], { onDiscard: () => {} }));
    expect(screen.getByRole("alert").textContent).not.toContain("Not accepted:");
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
    const view = render(list([{ id: "a", author: { kind: "me", name: "Duy" }, text: "chào" }], {}, { compact: true }));
    const log = view.container.querySelector(".cv-list > ol") as HTMLElement;
    expect(log.style.gap).toBe("var(--space-message-tight)");
  });

  it("spaces the conversation column with the same token", () => {
    const rule = /\n\.cv-list \{([^}]*)\}/.exec(conversationCss)?.[1] ?? "";
    expect(rule).toContain("gap: var(--space-message);");
    expect(rule).not.toMatch(/gap:\s*\d/);
  });
});
