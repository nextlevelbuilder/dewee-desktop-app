// @vitest-environment jsdom
import { createCapabilities, createFixtureTransport, createPreferences, memoryStorage } from "@dewee/core";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { RuntimeProvider } from "../../runtime";
import conversationCss from "./conversation.css?raw";
import type { TurnRefusal } from "./errors";
import { type MessageHandlers, MessageItem } from "./message-item";
import { MessageList } from "./message-list";
import { convMessages } from "./messages";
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
      failure: { retryable: false, clientReason: "not-on-web" },
    };
    render(list([refused], {}, { locale: "vi" }));
    const alert = screen.getByRole("alert");
    expect(alert.textContent).toContain("Không được chấp nhận: Tính năng này chưa có trong Dewee Chat trên web.");
    expect(alert.textContent).not.toMatch(/not available/);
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
    invalid: { en: "Dewee couldn't take this message as written", vi: "Tin nhắn này không hợp lệ nên Dewee không gửi được" },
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

  // A real send never sets a file refusal and a kind together; this message holds them all to pin the order.
  it("says one reason, the most specific: its own, then a file's type, then the refusal's kind", () => {
    const shown = (failure: NonNullable<ChatMessage["failure"]>) => {
      const m: ChatMessage = { id: "x", author: { kind: "me", name: "Duy" }, text: "báo giá", delivery: "failed", failure };
      render(
        <RuntimeProvider runtime={runtime}>
          <ul>
            <MessageItem m={m} names={[]} handlers={{ onDiscard: () => {} }} />
          </ul>
        </RuntimeProvider>,
      );
      const line = screen.getByRole("alert").textContent ?? "";
      cleanup();
      return line;
    };
    const own = "Not accepted: The attached files were already used by a message or have expired. Attach them again in a new message.";
    const file = "Not accepted: This file isn't UTF-8 text. Save it as UTF-8 and attach it in a new message";
    const kind = `Not accepted: ${copies.invalid.en}`;
    const all = shown({ retryable: false, clientReason: "files-used", fileRefusal: "text-encoding", refused: "invalid" });
    expect(all).toContain(own);
    expect(all).not.toContain(file);
    expect(all).not.toContain(kind);
    const fileAndKind = shown({ retryable: false, fileRefusal: "text-encoding", refused: "invalid" });
    expect(fileAndKind).toContain(file);
    expect(fileAndKind).not.toContain(kind);
  });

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

describe("a turn refused for a file's type", () => {
  afterEach(cleanup);

  // A refused turn offers only Delete, so each copy says what was wrong and that the files go in a new message.
  const one = {
    "type-refused": {
      en: "This file type isn't allowed. Attach a supported file in a new message",
      vi: "Loại tệp này không được phép. Hãy đính kèm tệp được hỗ trợ trong tin nhắn mới",
    },
    "type-mismatch": {
      en: "This file's contents don't match its type. Attach a supported file in a new message",
      vi: "Nội dung tệp không khớp với loại tệp. Hãy đính kèm tệp được hỗ trợ trong tin nhắn mới",
    },
    "macro-content": {
      en: "Files with macros aren't allowed. Attach a supported file in a new message",
      vi: "Không cho phép tệp chứa macro. Hãy đính kèm tệp được hỗ trợ trong tin nhắn mới",
    },
    "text-encoding": {
      en: "This file isn't UTF-8 text. Save it as UTF-8 and attach it in a new message",
      vi: "Tệp này không phải văn bản UTF-8. Hãy lưu tệp dưới dạng UTF-8 rồi đính kèm trong tin nhắn mới",
    },
  } as const;
  // The refusal does not say which file it was, so a turn with several files names none of them.
  const many: Record<keyof typeof one, { en: string; vi: string }> = {
    "type-refused": {
      en: "One of the attached files is a type that isn't allowed. Attach supported files in a new message",
      vi: "Một trong các tệp đính kèm có loại không được phép. Hãy đính kèm các tệp được hỗ trợ trong tin nhắn mới",
    },
    "type-mismatch": {
      en: "One of the attached files doesn't match its type. Attach supported files in a new message",
      vi: "Nội dung của một trong các tệp đính kèm không khớp với loại tệp. Hãy đính kèm các tệp được hỗ trợ trong tin nhắn mới",
    },
    "macro-content": {
      en: "Files with macros aren't allowed, and one of the attached files has them. Attach supported files in a new message",
      vi: "Không cho phép tệp chứa macro, và một trong các tệp đính kèm có chứa macro. Hãy đính kèm các tệp được hỗ trợ trong tin nhắn mới",
    },
    "text-encoding": {
      en: "One of the attached files isn't UTF-8 text. Save it as UTF-8 and attach the files in a new message",
      vi: "Một trong các tệp đính kèm không phải văn bản UTF-8. Hãy lưu tệp đó dưới dạng UTF-8 rồi đính kèm các tệp trong tin nhắn mới",
    },
  };
  const ref = (filename: string) => ({ path: `/uploads/u1/${filename}`, filename, mimeType: "text/plain" });
  const DELETE = { en: "Delete", vi: "Xoá" } as const;
  const turns: [string, Partial<ChatMessage>, Record<keyof typeof one, { en: string; vi: string }>][] = [
    ["one file", { media: [ref("notes.txt")] }, one],
    ["several files", { media: [ref("notes.txt"), ref("data.csv")] }, many],
    ["several files, as history lists them", { fileNames: ["notes.txt", "data.csv"] }, many],
  ];
  for (const [files, carried, copies] of turns) {
    for (const fileRefusal of Object.keys(copies) as (keyof typeof one)[]) {
      for (const locale of ["en", "vi"] as const) {
        it(`explains ${fileRefusal} for ${files} in ${locale}, with no Retry`, () => {
          const refused: ChatMessage = {
            id: "x",
            author: { kind: "me", name: "Duy" },
            text: "Read this",
            delivery: "failed",
            failure: { retryable: false, fileRefusal },
            ...carried,
          };
          render(list([refused], { onRetry: () => {}, onDiscard: () => {} }, { locale }));
          const notAccepted = locale === "en" ? "Not accepted" : "Không được chấp nhận";
          // The whole line, so a copy that gains a full stop or other words fails.
          expect(within(screen.getByRole("alert")).getByText(`${notAccepted}: ${copies[fileRefusal][locale]}`)).toBeTruthy();
          expect(screen.queryByRole("button", { name: /Retry|Thử lại/ })).toBeNull();
          // Delete is the one way on, which the copy relies on.
          expect(screen.getByRole("button", { name: DELETE[locale] })).toBeTruthy();
        });
      }
    }
  }

  it("never ends with a full stop, and never says to try again", () => {
    const turnCopy = (["en", "vi"] as const).flatMap((locale) =>
      Object.entries(convMessages[locale])
        .filter(([key]) => key.startsWith("turnFile"))
        .map(([, copy]) => copy),
    );
    expect(turnCopy).toHaveLength(16);
    for (const copy of turnCopy) {
      expect(copy.endsWith("."), copy).toBe(false);
      expect(copy, copy).not.toMatch(/try again|thử lại/i);
    }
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

  it("holds the progress dots still and visible for people who asked for less motion", () => {
    const still = /\.cv-dots i \{\s*animation: none;\s*opacity: 0\.55;\s*\}/.source;
    // As the system says, and as the app's own setting says.
    expect(conversationCss).toMatch(new RegExp(`@media \\(prefers-reduced-motion: reduce\\) \\{\\s*${still}`));
    expect(conversationCss).toMatch(new RegExp(`\\n\\[data-motion="reduce"\\] ${still}`));
  });
});

describe("a run this page did not start", () => {
  afterEach(cleanup);

  it("says the agent is still answering, not thinking, until its text arrives", () => {
    const run = { runId: "r1", status: "running" as const, text: "", thinking: false, tools: [], resumed: true };
    const props = {
      messages: [],
      agentName: "Lan",
      names: [],
      handlers: {},
      onRetryRun: () => {},
      onDismissRun: () => {},
      label: "Conversation",
    };
    const view = render(
      <RuntimeProvider runtime={runtime}>
        <MessageList {...props} run={run} />
      </RuntimeProvider>,
    );
    expect(screen.getByText("Lan is still answering. The answer appears here when it is done.")).toBeTruthy();
    view.rerender(
      <RuntimeProvider runtime={runtime}>
        <MessageList {...props} run={{ ...run, resumed: undefined }} />
      </RuntimeProvider>,
    );
    expect(screen.getByText("Lan is thinking…")).toBeTruthy();
  });
});
