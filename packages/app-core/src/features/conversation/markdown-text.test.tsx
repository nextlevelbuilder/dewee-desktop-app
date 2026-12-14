// @vitest-environment jsdom
import { createCapabilities, createFixtureTransport, createPreferences, memoryStorage } from "@dewee/core";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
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
    fireEvent(links[0] as HTMLAnchorElement, new MouseEvent("auxclick", { bubbles: true, cancelable: true, button: 1 }));
    expect(opened).toEqual(["https://dewee.sh/docs", "https://dewee.sh/docs"]);
    fireEvent(links[0] as HTMLAnchorElement, new MouseEvent("auxclick", { bubbles: true, cancelable: true, button: 2 }));
    expect(opened).toHaveLength(2);
    expect(links[0]?.getAttribute("title")).toBe("https://dewee.sh/docs");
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

/** Nothing executable or remote in the output, and every link is http, https or mailto. */
function expectInert(container: HTMLElement) {
  // The only SVG allowed is the app's own hidden icon (a done task's mark).
  expect(container.querySelector('script, img, iframe, object, embed, style, form, input, svg:not([aria-hidden="true"])')).toBeNull();
  for (const el of container.querySelectorAll("*")) {
    for (const attr of el.attributes) expect(attr.name.startsWith("on")).toBe(false);
  }
  for (const a of container.querySelectorAll("a")) expect(a.getAttribute("href") ?? "").toMatch(/^(https?:|mailto:)/);
}

describe("markdown safety", () => {
  afterEach(() => {
    cleanup();
    opened.length = 0;
  });

  it("never turns a dangerous link target into a link, in any letter case", () => {
    const { container } = md(
      [
        "[a](JAVASCRIPT:alert(1)) [b](javascript:alert(1)) [c](vbscript:msgbox(1)) [d](file:///etc/passwd)",
        "[e](data:text/html;base64,PHNjcmlwdD4=) [f](//evil.example/x) <javascript:alert(1)> [g](java\tscript:x)",
      ].join("\n"),
    );
    expect(container.querySelectorAll("a")).toHaveLength(0);
    expectInert(container);
    expect(container.textContent).toContain("<javascript:alert(1)>");
  });

  it("keeps HTML as text in a link label, a table cell, a quote, a list and a fence's language", () => {
    const { container } = md(
      [
        '[<img src=x onerror="alert(1)">](https://dewee.sh)',
        "",
        "| a | b |",
        "|---|---|",
        "| <script>alert(1)</script> | <iframe src=//x> |",
        "",
        "> <svg onload=alert(1)>",
        "- <b onclick=alert(1)>x</b>",
        "",
        '```<img src=x onerror="alert(1)">',
        "body",
        "```",
        "",
        "```js onerror=alert(1)",
        "x",
        "```",
      ].join("\n"),
    );
    expectInert(container);
    expect(container.querySelector("a")?.textContent).toBe('<img src=x onerror="alert(1)">');
    expect(screen.getByRole("cell", { name: "<script>alert(1)</script>" })).toBeTruthy();
    expect(container.querySelector("blockquote")?.textContent).toBe("<svg onload=alert(1)>");
    // A language that does not look like one is never shown.
    expect([...container.querySelectorAll(".md-lang")].map((l) => l.textContent)).toEqual(["", "js"]);
  });

  it("renders every prefix of a streaming reply without markup, ever", () => {
    const reply = [
      "# Plan",
      "",
      "Run **this** and `that`, see [docs](https://dewee.sh/docs).",
      "",
      "- [x] read the file",
      "- [ ] write the fix",
      "  1. nested step",
      "",
      "> quoted <script>alert(1)</script>",
      "",
      "| a | b |",
      "|---|---|",
      "| 1 | 2 |",
      "",
      "```ts",
      "const x = '<img src=x onerror=alert(1)>';",
      "```",
      "done",
    ].join("\n");
    for (let n = 0; n <= reply.length; n++) {
      const { container } = md(reply.slice(0, n));
      expectInert(container);
      cleanup();
    }
  });

  it("shows an unfinished fence as code and unfinished inline marks as text", () => {
    const { container } = md("Here:\n\n```py\nprint('<b>hi</b>')\n- not a list");
    expect(container.querySelector("pre")?.textContent).toBe("print('<b>hi</b>')\n- not a list");
    expect(container.querySelector(".md-lang")?.textContent).toBe("py");
    expect(container.querySelector("ul")).toBeNull();
    cleanup();
    for (const partial of ["`code", "**bold", "[t](https://exa", "- [", "| a | b |", "~~~"]) {
      const { container: c } = md(partial);
      expect(c.querySelector("a, strong, code:not(pre code)")).toBeNull();
      expectInert(c);
      cleanup();
    }
    const { container: open } = md("- [");
    expect(open.textContent).toBe("[");
  });

  it("finishes quickly on long unmatched marks", () => {
    const started = performance.now();
    for (const ch of ["`", "*", "[", "_", "~", ">", "- ", "|", "```\n"]) {
      const { container } = md(`${ch}a`.repeat(3000));
      expectInert(container);
      cleanup();
    }
    // Marks that never pair up: no code span, link or emphasis can close.
    for (const unmatched of ["``a` ".repeat(5000), "[a](".repeat(5000), "**a ".repeat(5000)]) {
      const { container } = md(unmatched);
      expect(container.querySelector("a, strong, em")).toBeNull();
      cleanup();
    }
    const { container } = md(`${">".repeat(500)} deep`);
    expect(container.querySelectorAll("blockquote").length).toBeLessThanOrEqual(6);
    expect(container.textContent).toContain("deep");
    expect(performance.now() - started).toBeLessThan(5000);
  });

  it("renders a long line of unmatched brackets in time that grows with its length, not its square", () => {
    // Quadratic matching took 9 s for the second line and 40 s for the third; linear is milliseconds.
    for (const line of ["[a ".repeat(130_000), "[".repeat(400_000), "[a](".repeat(100_000)]) {
      const started = performance.now();
      const { container } = md(line);
      expect(container.querySelector("a")).toBeNull();
      expect(container.textContent).toHaveLength(line.length);
      expect(performance.now() - started).toBeLessThan(2000);
      cleanup();
    }
  });
});

describe("markdown blocks", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("labels a code block with its language and closes only on a matching bare fence", () => {
    const { container } = md("````md\n```js\ninner\n```\n````\n\n~~~\nplain\n~~~");
    const blocks = container.querySelectorAll(".md-codeblock");
    expect(blocks).toHaveLength(2);
    expect(blocks[0]?.querySelector("pre")?.textContent).toBe("```js\ninner\n```");
    expect(screen.getByRole("figure", { name: "md code" })).toBeTruthy();
    expect(screen.getByRole("figure", { name: "Code" })).toBeTruthy();
    expect(blocks[1]?.querySelector(".md-lang")?.textContent).toBe("");
  });

  it("leaves stars and underscores that do not hug a word exactly as typed", () => {
    const typed = ["2 * 3 * 4", "*.ts and *.tsx", "a _ b _ c", "x ** y ** z", "a ~~ b ~~ c"];
    const { container } = md(typed.join("\n\n"));
    expect(container.querySelector("em, strong, s")).toBeNull();
    expect([...container.querySelectorAll("p")].map((p) => p.textContent)).toEqual(typed);
    cleanup();
    const { container: marked } = md("*one* **two** _three_ ~~four~~ snake_case_name");
    expect(marked.querySelector("em")?.textContent).toBe("one");
    expect(marked.querySelector("strong")?.textContent).toBe("two");
    expect(marked.querySelectorAll("em")[1]?.textContent).toBe("three");
    expect(marked.querySelector("s")?.textContent).toBe("four");
    expect(marked.textContent).toContain("snake_case_name");
  });

  it("leaves double underscores inside a word or a file name as typed", () => {
    const typed = ["__init__.py", "foo__bar__baz", "run my_module_test.py", "see __main__.py-style files"];
    const { container } = md(typed.join("\n\n"));
    expect(container.querySelector("em, strong")).toBeNull();
    expect([...container.querySelectorAll("p")].map((p) => p.textContent)).toEqual(typed);
    cleanup();
    const { container: marked } = md("This is __bold__. And _this_, too.");
    expect(marked.querySelector("strong")?.textContent).toBe("bold");
    expect(marked.querySelector("em")?.textContent).toBe("this");
  });

  it("keeps an escaped mark as typed without its backslash, and every backslash in a Windows path", () => {
    const { container } = md(
      ["\\*not italic\\*", "my\\_var and \\_\\_init\\_\\_", "\\[not a link\\](https://dewee.sh)", "\\`x\\` and \\\\"].join("\n\n"),
    );
    expect(container.querySelector("em, strong, a, code")).toBeNull();
    expect([...container.querySelectorAll("p")].map((p) => p.textContent)).toEqual([
      "*not italic*",
      "my_var and __init__",
      "[not a link](https://dewee.sh)",
      "`x` and \\",
    ]);
    cleanup();
    const paths = [
      "C:\\*.txt",
      "D:\\www\\_tmp",
      "\\\\server\\share\\_x",
      "C:\\proj\\__init__.py",
      "C:\\logs\\*.log",
      "C:\\Program Files\\_x",
      "\\\\đĩa\\ảnh\\_x",
    ];
    const { container: typed } = md(paths.join("\n\n"));
    expect(typed.querySelector("em, strong")).toBeNull();
    expect([...typed.querySelectorAll("p")].map((p) => p.textContent)).toEqual(paths);
    cleanup();
    // An escaped mark never closes emphasis opened before it.
    const { container: closers } = md("*a\\*\n\n**a \\* b**");
    expect(closers.querySelector("em")).toBeNull();
    expect([...closers.querySelectorAll("p")].map((p) => p.textContent)).toEqual(["*a*", "a * b"]);
    expect(closers.querySelector("strong")?.textContent).toBe("a * b");
  });

  it("draws a rule for --- right under a line of text", () => {
    const { container } = md("Summary\n---\nDetails\n***\nEnd\n--\nstill text");
    expect(container.querySelectorAll("hr")).toHaveLength(2);
    expect([...container.querySelectorAll("p")].map((p) => p.textContent)).toEqual(["Summary", "Details", "End\n--\nstill text"]);
  });

  it("keeps tab indentation inside code", () => {
    const { container } = md("```go\nfunc f() {\n\treturn\n}\n```");
    expect(container.querySelector("pre")?.textContent).toBe("func f() {\n\treturn\n}");
  });

  it("copies a code block and says so only once the clipboard took it", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    md("```sh\nls -la\n```");
    fireEvent.click(screen.getByRole("button", { name: "Copy" }));
    expect(writeText).toHaveBeenCalledWith("ls -la");
    expect(await screen.findByRole("button", { name: "Copied" })).toBeTruthy();
    expect(screen.getByRole("status").textContent).toBe("Copied");
  });

  it("says a copy failed instead of claiming it worked, in Vietnamese too", async () => {
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText: vi.fn().mockRejectedValue(new Error("denied")) } });
    render(
      <RuntimeProvider runtime={{ ...runtime, preferences: createPreferences(memoryStorage(), "vi") }}>
        <MarkdownText text={"```\nx\n```"} names={[]} />
      </RuntimeProvider>,
    );
    expect(screen.getByRole("figure", { name: "Mã" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Sao chép" }));
    expect(await screen.findByRole("button", { name: "Không sao chép được" })).toBeTruthy();
  });

  it("offers no copy button where the page has no clipboard", () => {
    vi.stubGlobal("navigator", { ...navigator, clipboard: undefined });
    md("```\nx\n```");
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("shows task items as read-only marks with their state in words", () => {
    const { container } = md("- [x] read the file\n- [ ] write the **fix**\n- plain");
    expect(container.querySelector("input")).toBeNull();
    const items = [...container.querySelectorAll("li")].map((li) => li.textContent);
    expect(items).toEqual(["Done: read the file", "Not done: write the fix", "plain"]);
    expect(container.querySelectorAll("li.md-task .md-check svg")).toHaveLength(1);
    expect(container.querySelector("li.md-task strong")?.textContent).toBe("fix");
  });

  it("keeps a task's label on its mark's line when the task holds a nested list", () => {
    const { container } = md("- [ ] parent\n  - child\n- [x] done");
    const task = container.querySelector("ul > li.md-task") as HTMLElement;
    expect(task.querySelector(":scope > p")).toBeNull();
    expect([...task.childNodes].map((n) => n.nodeName)).toEqual(["SPAN", "SPAN", "#text", "UL"]);
    expect(task.childNodes[2]?.textContent).toBe("parent");
    expect(task.querySelector(":scope > ul > li")?.textContent).toBe("child");
  });

  it("nests lists by indentation and holds blocks inside list items and quotes", () => {
    const { container } = md("1. first\n   - sub a\n   - sub b\n2. second\n  continued\n\n> **quoted**\n> - one\n> - two\n>\n> > deeper");
    expect(container.querySelectorAll("ol > li")).toHaveLength(2);
    expect(container.querySelectorAll("ol > li > ul > li")).toHaveLength(2);
    expect(container.querySelector("ol > li:nth-child(2)")?.textContent).toBe("second\ncontinued");
    expect(container.querySelectorAll("blockquote > ul > li")).toHaveLength(2);
    expect(container.querySelector("blockquote strong")?.textContent).toBe("quoted");
    expect(container.querySelector("blockquote blockquote")?.textContent).toBe("deeper");
  });

  it("keeps code in a list item exactly as typed, however far the fence is indented, and copies it unchanged", () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    const cases: [string, string][] = [
      ["1. x\n  ```py\n  def f():\n      return 1\n  ```", "def f():\n    return 1"],
      ["- x\n    ```py\n    def f():\n        return 1\n    ```", "def f():\n    return 1"],
      ["1. x\n   ```py\n   def f():\n       return 1\n   ```", "def f():\n    return 1"],
      ["- ```sh\n  ls\n    -la\n  ```", "ls\n  -la"],
      ["- a\n  - b\n    ```go\n    func f() {\n    \treturn\n    }\n    ```", "func f() {\n\treturn\n}"],
      ["1. x\n\t```go\n\tif a {\n\t\treturn\n\t}\n\t```", "if a {\n\treturn\n}"],
    ];
    for (const [typed, code] of cases) {
      const { container } = md(typed);
      expect(container.querySelector("li pre")?.textContent).toBe(code);
      fireEvent.click(screen.getByRole("button", { name: "Copy" }));
      expect(writeText).toHaveBeenLastCalledWith(code);
      cleanup();
    }
  });

  it("keeps a blank line inside a list item's fence as code and the list going after it", () => {
    const { container } = md("1. Run:\n   ```sh\n   npm ci\n\n   npm test\n   ```\n2. Then reply **ok**\n\nAfter.");
    expect(container.querySelectorAll("ol > li")).toHaveLength(2);
    expect(container.querySelector("ol > li pre")?.textContent).toBe("npm ci\n\nnpm test");
    expect(container.querySelectorAll("pre")).toHaveLength(1);
    expect(container.querySelector("ol > li:nth-child(2) strong")?.textContent).toBe("ok");
    expect(container.querySelector(".md > p:last-child")?.textContent).toBe("After.");
  });

  it("formats a person's message the same way as an agent's", () => {
    const messages: ChatMessage[] = [
      { id: "1", author: { kind: "me", name: "Duy" }, text: "Try `npm ci` and **@Lan** <b>x</b>", at: 1_700_000_000_000 },
      { id: "2", author: { kind: "person", name: "Lan" }, text: "- [x] done", at: 1_700_000_000_000 },
    ];
    const { container } = render(
      <RuntimeProvider runtime={runtime}>
        <MessageList
          messages={messages}
          run={null}
          agentName="Dev"
          names={["Lan"]}
          handlers={{}}
          onRetryRun={() => {}}
          onDismissRun={() => {}}
          label="Conversation"
        />
      </RuntimeProvider>,
    );
    expect(container.querySelector("code")?.textContent).toBe("npm ci");
    expect(container.querySelector("strong")?.textContent).toBe("@Lan");
    expect(container.querySelector("b:not(.who b)")).toBeNull();
    expect(container.textContent).toContain("<b>x</b>");
    expect(container.querySelector("li.md-task")).toBeTruthy();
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
