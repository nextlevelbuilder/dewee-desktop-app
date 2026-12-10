// @vitest-environment jsdom
import { createCapabilities, createFixtureTransport, createPreferences, memoryStorage } from "@dewee/core";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { RuntimeProvider } from "../../runtime";
import { MarkdownText, safeHref } from "./markdown-text";
import { MessageList } from "./message-list";
import type { ChatMessage } from "./types";

const opened: string[] = [];
const runtime = {
  platform: "desktop" as const,
  demo: false,
  transport: createFixtureTransport({}),
  capabilities: createCapabilities({ chat: "live" }),
  preferences: createPreferences(memoryStorage(), "en"),
  openExternal: (url: string) => opened.push(url),
};

function md(text: string) {
  return render(
    <RuntimeProvider runtime={runtime}>
      <MarkdownText text={text} names={["Lan"]} />
    </RuntimeProvider>,
  );
}

describe("agent markdown", () => {
  afterEach(() => {
    cleanup();
    opened.length = 0;
  });

  it("renders bold, lists and GFM tables instead of raw markup", () => {
    const { container } = md(
      "**Open windows — 13 total:**\n\n| App | Window title |\n|---|---|\n| **Chrome** | Dewee - Claude Code |\n| Finder | Downloads |\n\n- one\n- two\n\n1. first\n2. second",
    );
    expect(container.querySelector("strong")?.textContent).toBe("Open windows — 13 total:");
    expect(screen.getByRole("columnheader", { name: "Window title" })).toBeTruthy();
    expect(screen.getAllByRole("row")).toHaveLength(3);
    expect(screen.getByRole("cell", { name: "Chrome" }).querySelector("strong")).toBeTruthy();
    expect(container.querySelectorAll("ul > li")).toHaveLength(2);
    expect(container.querySelectorAll("ol > li")).toHaveLength(2);
    expect(container.textContent).not.toContain("|---|");
    expect(container.textContent).not.toContain("**");
  });

  it("keeps raw HTML as text and never injects markup", () => {
    const { container } = md('<script>alert(1)</script> <img src=x onerror="alert(1)"> **ok**');
    expect(container.querySelector("script")).toBeNull();
    expect(container.querySelector("img")).toBeNull();
    expect(container.textContent).toContain("<script>alert(1)</script>");
  });

  it("links only http, https and mailto, and opens them outside the app", () => {
    const { container } = md("[docs](https://dewee.sh/docs) [bad](javascript:alert(1)) [data](data:text/html,x)");
    const links = container.querySelectorAll("a");
    expect(links).toHaveLength(1);
    fireEvent.click(links[0] as HTMLAnchorElement);
    expect(opened).toEqual(["https://dewee.sh/docs"]);
    expect(container.textContent).toContain("bad");
    expect(safeHref("javascript:alert(1)")).toBeUndefined();
    expect(safeHref("/v1/files/x.png")).toBeUndefined();
  });

  it("never loads a remote image: it is shown as a link", () => {
    const { container } = md("![shot](https://tracker.example/p.png)");
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector("a")?.textContent).toBe("shot");
  });

  it("does not format inside code, and highlights mentions in text", () => {
    const { container } = md("Ask @Lan to run `**not bold**`\n\n```\n| a |\n|---|\n```");
    expect(container.querySelector("code")?.textContent).toBe("**not bold**");
    expect(container.querySelector("pre")?.textContent).toBe("| a |\n|---|");
    expect(container.querySelector("table")).toBeNull();
  });
});

describe("avatars on rows without a name", () => {
  afterEach(cleanup);

  it("uses my name and the agent's name, never a question mark", () => {
    const messages: ChatMessage[] = [
      { id: "1", author: { kind: "me", name: "" }, text: "old", at: 1_700_000_000_000 },
      { id: "2", author: { kind: "agent", name: "" }, text: "old answer", at: 1_700_000_000_000 },
      { id: "3", author: { kind: "me", name: "duy@example.com" }, text: "new", at: 1_700_000_900_000 },
    ];
    const { container } = render(
      <RuntimeProvider runtime={runtime}>
        <MessageList
          messages={messages}
          run={null}
          agentName="Dev"
          names={[]}
          handlers={{}}
          onRetryRun={() => {}}
          onDismissRun={() => {}}
          label="Conversation"
        />
      </RuntimeProvider>,
    );
    const initials = [...container.querySelectorAll(".av")].map((a) => a.textContent);
    expect(initials).not.toContain("?");
    expect(initials).toEqual(["D", "D", "D"]);
    expect(screen.getAllByText("Dev").length).toBeGreaterThan(0);
  });
});

describe("files an agent turn holds", () => {
  afterEach(cleanup);

  it("names a screenshot from history and says its preview is not available, in Vietnamese too", async () => {
    const { parseHistory } = await import("./parse");
    const messages = parseHistory([
      { id: "1", role: "assistant", content: "", attachments: [{ kind: "image", name: "shot.png", mimeType: "image/png" }] },
    ]);
    expect(messages).toHaveLength(1);
    render(
      <RuntimeProvider runtime={{ ...runtime, preferences: createPreferences(memoryStorage(), "vi") }}>
        <MessageList
          messages={messages}
          run={null}
          agentName="Dev"
          names={[]}
          handlers={{}}
          onRetryRun={() => {}}
          onDismissRun={() => {}}
          label="Hội thoại"
        />
      </RuntimeProvider>,
    );
    const list = screen.getByRole("list", { name: "Tệp trong tin nhắn này" });
    expect(list.textContent).toContain("Hình ảnh");
    expect(list.textContent).toContain("shot.png");
    expect(list.textContent).toContain("Ứng dụng chưa hỗ trợ xem trước");
  });
});
