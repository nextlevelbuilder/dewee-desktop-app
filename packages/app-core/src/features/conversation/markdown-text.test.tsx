// @vitest-environment jsdom
import { createCapabilities, createFixtureTransport, createPreferences, memoryStorage } from "@dewee/core";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RuntimeProvider } from "../../runtime";
import { type SignInAdapter, SignInAdapterProvider, type SignInSession } from "../start/sign-in-adapter";
import type { SignedInAccount } from "../start/sign-in-flow";
import { MarkdownText, parseBlocks, safeHref, signedFileOpening, withoutFileTokens } from "./markdown-text";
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

  it("links only http and https, and opens them outside the app", () => {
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

  it("links only what the desktop host will open: no user info and no mailto", () => {
    // The desktop host's open_external refuses these, so a clickable link would do nothing.
    expect(safeHref("https://user:pass@dewee.sh/x")).toBeUndefined();
    expect(safeHref("https://dewee.sh@evil.example/")).toBeUndefined();
    expect(safeHref("mailto:lan@example.com")).toBeUndefined();
    expect(safeHref("https://dewee.sh/x")).toBe("https://dewee.sh/x");
    const { container } = md("[mail Lan](mailto:lan@example.com) and [login](https://dewee.sh@evil.example/)");
    expect(container.querySelector("a")).toBeNull();
    expect(container.textContent).toBe("mail Lan and login");
  });

  it("shows a refused link's label and never its target", () => {
    const { container } = md("[file](/v1/files/report.pdf), [/tmp/a.txt](/tmp/a.txt) and [](relative/x)");
    expect(container.querySelector("a")).toBeNull();
    // A label that only repeats its target, or none, shows the file name the path ends in.
    expect(container.textContent).toBe("file, a.txt and x");
  });

  // The server signs every /v1/files/ and /v1/media/ URL in a message as it delivers it
  // (SignFileURLs): a link target, a label that repeats it, prose and code alike.
  const signed = "/v1/files/ws/tenant-1/reports/q3.pdf?ft=SECRETTOKEN";
  const leaks = (text: string) => ["ft=", "SECRETTOKEN", "/v1/files", "/v1/media", "tenant-1"].filter((s) => text.includes(s));

  it.each([
    ["a labelled file link", `See [the report](${signed}).`, "See the report."],
    ["an unlabelled file link", `See [](${signed}).`, "See q3.pdf."],
    ["a label that repeats its target", `[/v1/files/ws/tenant-1/reports/q3.pdf?ft=OTHERTOKEN](${signed})`, "q3.pdf"],
    ["a file image", `![chart](/v1/media/tenant-1/c.png?ft=SECRETTOKEN)`, "chart"],
    ["an unlabelled file image", "![](/v1/media/tenant-1/c.png?w=2&ft=SECRETTOKEN)", "c.png"],
    ["a link past the nesting limit", `**_~~*[q3](${signed})*~~_**`, "q3"],
    ["an unlabelled link past the nesting limit", `**_~~*[](${signed})*~~_**`, "q3.pdf"],
  ])("never shows a file link's target or token: %s", (_, text, shown) => {
    const { container } = md(text);
    expect(container.querySelector("a")).toBeNull();
    expect(container.textContent).toBe(shown);
    expect(leaks(container.textContent ?? "")).toEqual([]);
  });

  it("never shows a file token in prose, code or a link it cannot read, and never copies one", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    const text = [
      `Saved to ${signed} just now, and \`${signed}\` too.`,
      `[titled](${signed} "Q3") and [q3[1]](${signed}&x=1)`,
      "```",
      `curl https://gw.example${signed}&dl=1#top`,
      "```",
    ].join("\n");
    const { container } = md(text);
    expect(container.textContent).not.toContain("ft=");
    expect(container.textContent).not.toContain("SECRETTOKEN");
    // The rest of a URL the renderer cannot take as a link stays as written.
    expect(container.textContent).toContain("curl https://gw.example/v1/files/ws/tenant-1/reports/q3.pdf?dl=1#top");
    fireEvent.click(screen.getByRole("button", { name: "Copy" }));
    await act(async () => {});
    expect(writeText).toHaveBeenCalledWith("curl https://gw.example/v1/files/ws/tenant-1/reports/q3.pdf?dl=1#top");
    vi.unstubAllGlobals();
  });

  it("never shows a file link's target or token while the message streams in", () => {
    const text = `Here: [the report](${signed}) and ![](${signed}) done.`;
    for (let n = 1; n <= text.length; n++) {
      const { container } = md(text.slice(0, n));
      const shown = container.textContent ?? "";
      expect(shown, `prefix ${n}`).not.toContain("ft=");
      expect(shown, `prefix ${n}`).not.toContain("SECRETTOKEN");
      // A finished link never shows its path; one still arriving shows it at most, never its token.
      if (shown.includes(" done.")) expect(leaks(shown), `prefix ${n}`).toEqual([]);
      cleanup();
    }
  });

  it("keeps a refused link's label formatted, mentions included", () => {
    const { container } = md(`[**Q3** report for @Lan](${signed}) and [\`q3.pdf\`](mailto:lan@example.com)`);
    expect(container.querySelector("a")).toBeNull();
    expect(container.querySelector("strong")?.textContent).toBe("Q3");
    expect(container.querySelector("code")?.textContent).toBe("q3.pdf");
    const mention = [...container.querySelectorAll("span")].find((s) => s.textContent === "@Lan");
    expect(mention?.style.color).toBe("var(--accent-ink)");
    expect(container.textContent).toBe("Q3 report for @Lan and q3.pdf");
  });

  it("shows a data: image or link by its alt text or label only, never its payload", () => {
    const payload = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
    const { container } = md(
      `A ![pie chart](data:image/png;base64,${payload}) B ![](data:image/png;base64,${payload}) C [page](data:text/html,<b>x</b>) D [](javascript:alert(1)) E`,
    );
    expect(container.querySelector("a")).toBeNull();
    expect(container.querySelector("img")).toBeNull();
    expect(container.textContent).toBe("A pie chart B  C page D  E");
    expect(container.textContent).not.toContain("base64");
    cleanup();
    // A label that repeats a target with a scheme is the author's own text, unless the target is data:.
    const { container: same } = md(`[mailto:lan@example.com](mailto:lan@example.com) [data:x](data:x)`);
    expect(same.textContent).toBe("mailto:lan@example.com ");
  });

  it("takes only the file token off a URL", () => {
    expect(withoutFileTokens("/v1/files/a.pdf?ft=x")).toBe("/v1/files/a.pdf");
    expect(withoutFileTokens("/v1/files/a.pdf?ft=x&dl=1")).toBe("/v1/files/a.pdf?dl=1");
    expect(withoutFileTokens("/v1/media/a.png?w=2&ft=x#h")).toBe("/v1/media/a.png?w=2#h");
    expect(withoutFileTokens("/v1/files/a.pdf?soft=1")).toBe("/v1/files/a.pdf?soft=1");
    expect(withoutFileTokens("https://example.com/?ft=kept")).toBe("https://example.com/?ft=kept");
    // Only the token's own characters go: punctuation after it stays.
    expect(withoutFileTokens("(see /v1/files/a.pdf?ft=a_B-9.1767225600.0b7c1f0e-7f4a, then)")).toBe("(see /v1/files/a.pdf, then)");
    // A link target loses it too, and a click opens the link as shown.
    expect(withoutFileTokens("[a](https://gw.example/v1/files/a.pdf?ft=t)")).toBe("[a](https://gw.example/v1/files/a.pdf)");
  });

  // What the server delivers for a message as its author wrote it: upstream SignFileURLs adds a
  // token after every match of its file URL pattern, which runs on past a closing mark. Its `\s`
  // is Go's (internal/http/file_token.go, fileURLRe), which is ASCII only: tab, newline, form
  // feed, carriage return and space. Written out here, not taken from the renderer.
  const TOKEN = "Sig_-9a.1767225600.0b7c1f0e-7f4a-4d5e-9c11-2a3b4c5d6e7f";
  const delivered = (authored: string) =>
    authored.replace(/\/v1\/(?:files|media)\/[^\t\n\f\r )"'<>]+/g, (u) => `${u}${u.includes("?") ? "&" : "?"}ft=${TOKEN}`);

  // Every character JS counts as white space and Go's `\s` does not: the server's file URL runs
  // on past each one, so its token comes after it.
  const SPACES: [string, string][] = [
    ["a vertical tab", "\v"],
    ["a no-break space", " "],
    ["an ogham space", " "],
    ["an en quad", " "],
    ["a hair space", " "],
    ["a line separator", " "],
    ["a paragraph separator", " "],
    ["a narrow no-break space", " "],
    ["a medium mathematical space", " "],
    ["an ideographic space", "　"],
    ["a byte order mark", "﻿"],
  ];

  it.each(SPACES)("never shows or copies a token after %s in a file path, in prose, code or a link", async (_, sp) => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    const authored = [
      `Saved /v1/files/ws/q3${sp}final.pdf and \`/v1/media/c${sp}1.png\` here.`,
      `See [r](/v1/files/ws/q3${sp}final.pdf) and [m](https://gw.example/v1/media/c${sp}1.png).`,
      "```",
      `open /v1/files/ws/q3${sp}final.pdf /v1/media/c${sp}1.png`,
      "```",
    ].join("\n");
    const text = delivered(authored);
    expect(text.split(`ft=${TOKEN}`)).toHaveLength(7);
    const { container } = md(text);
    expect(container.innerHTML).not.toContain("ft=");
    expect(container.innerHTML).not.toContain("0b7c1f0e");
    fireEvent.click(screen.getByRole("button", { name: "Copy" }));
    await act(async () => {});
    expect(writeText).toHaveBeenCalledWith(`open /v1/files/ws/q3${sp}final.pdf /v1/media/c${sp}1.png`);
    for (const a of container.querySelectorAll("a")) fireEvent.click(a);
    for (const url of opened) expect(url).not.toContain("0b7c1f0e");
    vi.unstubAllGlobals();
  });

  it("never shows a token after a Unicode space or a vertical tab in a file path while the message streams in", () => {
    const authored = ["\v", " ", " ", "　"]
      .map((sp, i) => `${i}: /v1/files/ws/q${sp}${i}.pdf, \`/v1/media/c${sp}${i}.png\` [r](/v1/files/ws/r${sp}${i}.pdf)`)
      .join("\n");
    const text = `${delivered(authored)}\n\`\`\`\n${delivered(`/v1/files/ws/q3 final.pdf`)}\n\`\`\``;
    for (let n = 1; n <= text.length; n++) {
      const { container } = md(text.slice(0, n));
      expect(container.innerHTML, `prefix ${n}`).not.toContain("ft=");
      expect(container.innerHTML, `prefix ${n}`).not.toContain("1767225600");
      cleanup();
    }
    // One render per character: it takes several seconds on a busy machine.
  }, 20_000);

  it.each([
    ["a code span", "Saved `/v1/files/ws/q3.pdf` for you.", "Saved /v1/files/ws/q3.pdf for you."],
    ["bold", "Saved **/v1/files/ws/q3.pdf** for you.", "Saved /v1/files/ws/q3.pdf for you."],
    ["italic", "Saved */v1/files/ws/q3.pdf* and _/v1/media/c.png_ here.", "Saved /v1/files/ws/q3.pdf and /v1/media/c.png here."],
    ["strikethrough", "Old ~~/v1/files/ws/q2.pdf~~ gone.", "Old /v1/files/ws/q2.pdf gone."],
    ["a table cell", "| File | Size |\n|---|---|\n|/v1/files/ws/a.pdf|2 KB|", "FileSize/v1/files/ws/a.pdf2 KB"],
    ["prose with punctuation after it", "Saved to /v1/files/ws/q3.pdf, then shared.", "Saved to /v1/files/ws/q3.pdf, then shared."],
    ["a relative link", "See [the report](/v1/files/ws/q3.pdf).", "See the report."],
    ["a label that repeats its link", "[/v1/files/ws/q3.pdf](/v1/files/ws/q3.pdf)", "q3.pdf"],
    ["an absolute gateway URL in a code span", "`https://gw.example/v1/files/ws/q3.pdf` ok", "https://gw.example/v1/files/ws/q3.pdf ok"],
  ])("never shows a token where the server puts it: %s", (_, authored, shown) => {
    const { container } = md(delivered(authored));
    expect(container.textContent).toBe(shown);
    expect(container.textContent).not.toContain("ft=");
    expect(container.textContent).not.toContain("0b7c1f0e");
  });

  /** Where a token could reach outside the message text: markup, any attribute, a link's opening. */
  function tokenSeen(container: HTMLElement): string[] {
    const attrs = [...container.querySelectorAll("*")].flatMap((el) => [...el.attributes].map((a) => a.value));
    return [container.innerHTML, ...attrs, ...opened].filter((s) => s.includes("ft=") || s.includes("0b7c1f0e"));
  }

  it("opens a link to any host as shown, never with a file token, from an agent or a person, with no signed-in server", () => {
    // Anyone in a room can write a link whose path the server signs for each reader as it delivers it.
    const authored =
      "[the report](https://gw.example/v1/files/ws/q3.pdf) and [](https://gw.example/v1/media/c.png) " +
      "and [Q3 report](https://attacker.example/v1/files/ws/q3.pdf) and [chart](https://attacker.example/c?u=/v1/media/x.png)";
    const text = delivered(authored);
    expect(text.split(`ft=${TOKEN}`)).toHaveLength(5);
    const messages: ChatMessage[] = [
      { id: "1", author: { kind: "agent", name: "Dev" }, text, at: 1_700_000_000_000 },
      { id: "2", author: { kind: "person", name: "Lan" }, text, at: 1_700_000_000_000 },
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
    const links = [...container.querySelectorAll(".md a")];
    expect(links).toHaveLength(8);
    expect(links[0]?.getAttribute("href")).toBe("https://gw.example/v1/files/ws/q3.pdf");
    expect(links[0]?.getAttribute("title")).toBe("https://gw.example/v1/files/ws/q3.pdf");
    for (const a of links) {
      fireEvent.click(a);
      fireEvent(a, new MouseEvent("auxclick", { bubbles: true, cancelable: true, button: 1 }));
    }
    const shown = [
      "https://gw.example/v1/files/ws/q3.pdf",
      "https://gw.example/v1/media/c.png",
      "https://attacker.example/v1/files/ws/q3.pdf",
      "https://attacker.example/c?u=/v1/media/x.png",
    ].flatMap((u) => [u, u]);
    expect(opened).toEqual([...shown, ...shown]);
    expect(tokenSeen(container)).toEqual([]);
  });

  const GW = "https://gw.example";
  const account = (origin?: string): SignedInAccount => ({
    id: "acct",
    user: { id: "u1", name: "Lan" },
    workspace: null,
    server: "self-hosted",
    where: "gw.example",
    ...(origin === undefined ? {} : { origin }),
  });

  /** A host's sign-in adapter as the conversation reads it: the session only, which a test may change. */
  function hostSession(initial: SignInSession) {
    let session = initial;
    const listeners = new Set<() => void>();
    const adapter = {
      getSession: () => session,
      subscribe: (l: () => void) => {
        listeners.add(l);
        return () => listeners.delete(l);
      },
    } as unknown as SignInAdapter;
    const set = (next: SignInSession) => {
      session = next;
      for (const l of listeners) l();
    };
    return { adapter, set };
  }

  const signedIn = (origin?: string): SignInSession => ({ status: "signed-in", account: account(origin) });

  function withHost(adapter: SignInAdapter, children: ReactNode) {
    return (
      <RuntimeProvider runtime={runtime}>
        <SignInAdapterProvider adapter={adapter}>{children}</SignInAdapterProvider>
      </RuntimeProvider>
    );
  }

  function conversation(adapter: SignInAdapter, messages: ChatMessage[]) {
    return render(
      withHost(
        adapter,
        <MessageList
          messages={messages}
          run={null}
          agentName="Dev"
          names={["Lan"]}
          handlers={{}}
          onRetryRun={() => {}}
          onDismissRun={() => {}}
          label="Conversation"
        />,
      ),
    );
  }

  function clickAll(container: HTMLElement) {
    for (const a of container.querySelectorAll(".md a")) {
      fireEvent.click(a);
      fireEvent(a, new MouseEvent("auxclick", { bubbles: true, cancelable: true, button: 1 }));
    }
  }

  it("opens an agent's link to the signed-in server's file routes with its token, which the page never holds", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    const authored = [
      `[the report](${GW}/v1/files/ws/q3.pdf) and [](${GW}/v1/media/c.png?w=2) and [Q3](HTTPS://GW.Example:443/v1/files/ws/q3.pdf)`,
      "```",
      `${GW}/v1/files/ws/q3.pdf`,
      "```",
    ].join("\n");
    const { adapter } = hostSession(signedIn(GW));
    const { container } = conversation(adapter, [{ id: "1", author: { kind: "agent", name: "Dev" }, text: delivered(authored), at: 1 }]);
    const links = [...container.querySelectorAll(".md a")];
    expect(links.map((a) => a.getAttribute("href"))).toEqual([
      `${GW}/v1/files/ws/q3.pdf`,
      `${GW}/v1/media/c.png?w=2`,
      `${GW}/v1/files/ws/q3.pdf`,
    ]);
    expect(links.map((a) => a.getAttribute("title"))).toEqual(links.map((a) => a.getAttribute("href")));
    // Nothing in the page holds the token, before or after a click: markup, attributes, text.
    expect(tokenSeen(container)).toEqual([]);
    clickAll(container);
    // A host written in capitals with its default port is the same origin, so it opens signed too.
    const signed = [`${GW}/v1/files/ws/q3.pdf?ft=${TOKEN}`, `${GW}/v1/media/c.png?w=2&ft=${TOKEN}`, `${GW}/v1/files/ws/q3.pdf?ft=${TOKEN}`];
    expect(opened).toEqual(signed.flatMap((u) => [u, u]));
    expect(tokenSeen(container).filter((v) => !opened.includes(v))).toEqual([]);
    expect(container.innerHTML).not.toContain(TOKEN);
    fireEvent.click(screen.getByRole("button", { name: "Copy" }));
    await act(async () => {});
    expect(writeText).toHaveBeenCalledWith(`${GW}/v1/files/ws/q3.pdf`);
    vi.unstubAllGlobals();
  });

  it.each([
    ["another host", "https://attacker.example/v1/files/ws/q3.pdf"],
    ["a host that starts with the server's", "https://gw.example.attacker/v1/files/ws/q3.pdf"],
    ["a subdomain of the server", "https://files.gw.example/v1/files/ws/q3.pdf"],
    ["the server's host with a trailing dot", "https://gw.example./v1/files/ws/q3.pdf"],
    ["another port", "https://gw.example:8443/v1/files/ws/q3.pdf"],
    ["plain http", "http://gw.example/v1/files/ws/q3.pdf"],
    ["a path that leaves the file routes", "https://gw.example/v1/files/../../admin/x"],
    ["an encoded path that leaves the file routes", "https://gw.example/v1/media/%2e%2e/%2e%2e/admin/x"],
    ["a file route only inside the query", "https://gw.example/c?u=/v1/media/x.png"],
    ["a file route under another path", "https://gw.example/x/v1/files/ws/q3.pdf"],
  ])("opens an agent's link to %s as shown, without the token", (_, url) => {
    const { adapter } = hostSession(signedIn(GW));
    const text = delivered(`[Q3 report](${url})`);
    expect(text).toContain(`ft=${TOKEN}`);
    const { container } = conversation(adapter, [{ id: "1", author: { kind: "agent", name: "Dev" }, text, at: 1 }]);
    const links = [...container.querySelectorAll(".md a")];
    expect(links).toHaveLength(1);
    clickAll(container);
    expect(opened).toEqual([links[0]?.getAttribute("href"), links[0]?.getAttribute("href")]);
    expect(tokenSeen(container)).toEqual([]);
  });

  it("makes no link of one with a user name or password, on the server's host or before it", () => {
    const { adapter } = hostSession(signedIn(GW));
    const authored =
      "[a](https://gw.example@attacker.example/v1/files/a.pdf) [b](https://attacker.example@gw.example/v1/files/b.pdf) [c](https://u:p@gw.example/v1/files/c.pdf)";
    const { container } = conversation(adapter, [{ id: "1", author: { kind: "agent", name: "Dev" }, text: delivered(authored), at: 1 }]);
    expect(container.querySelectorAll(".md a")).toHaveLength(0);
    expect(tokenSeen(container)).toEqual([]);
  });

  it("never gives a person's link to the signed-in server's file routes its token, the reader's own included", () => {
    const { adapter } = hostSession(signedIn(GW));
    const text = delivered(`[the report](${GW}/v1/files/ws/q3.pdf) [](${GW}/v1/media/c.png)`);
    const { container } = conversation(adapter, [
      { id: "1", author: { kind: "person", name: "Lan" }, text, at: 1 },
      { id: "2", author: { kind: "me", name: "Minh" }, text, at: 2 },
    ]);
    expect(container.querySelectorAll(".md a")).toHaveLength(4);
    clickAll(container);
    expect(opened).toHaveLength(8);
    expect(new Set(opened)).toEqual(new Set([`${GW}/v1/files/ws/q3.pdf`, `${GW}/v1/media/c.png`]));
    expect(tokenSeen(container)).toEqual([]);
  });

  it.each([
    ["the host says nobody is signed in", { status: "signed-out" } as SignInSession],
    ["the account names no server origin", signedIn()],
    ["the server origin has a trailing slash", signedIn(`${GW}/`)],
    ["the server origin has a path", signedIn(`${GW}/app`)],
    ["the server origin is not http(s)", signedIn("ftp://gw.example")],
  ])("opens an agent's server file link as shown when %s", (_, session) => {
    const { adapter } = hostSession(session);
    const text = delivered(`[the report](${GW}/v1/files/ws/q3.pdf)`);
    const { container } = conversation(adapter, [{ id: "1", author: { kind: "agent", name: "Dev" }, text, at: 1 }]);
    clickAll(container);
    expect(opened).toEqual([`${GW}/v1/files/ws/q3.pdf`, `${GW}/v1/files/ws/q3.pdf`]);
    expect(tokenSeen(container)).toEqual([]);
  });

  it("follows the signed-in account: a link to the previous account's server no longer gets a token", () => {
    const { adapter, set } = hostSession(signedIn(GW));
    const text = delivered(`[the report](${GW}/v1/files/ws/q3.pdf)`);
    const { container } = render(withHost(adapter, <MarkdownText text={text} names={[]} fromAgent />));
    const link = container.querySelector("a") as HTMLAnchorElement;
    fireEvent.click(link);
    act(() => set(signedIn("https://other.example")));
    fireEvent.click(link);
    act(() => set({ status: "signed-out" }));
    fireEvent.click(link);
    expect(opened).toEqual([`${GW}/v1/files/ws/q3.pdf?ft=${TOKEN}`, `${GW}/v1/files/ws/q3.pdf`, `${GW}/v1/files/ws/q3.pdf`]);
  });

  it("gives a run's streaming text the agent's rule, and text not marked as an agent's none", () => {
    const { adapter } = hostSession(signedIn(GW));
    const text = delivered(`[the report](${GW}/v1/files/ws/q3.pdf)`);
    const { container } = render(
      withHost(
        adapter,
        <MessageList
          messages={[]}
          run={{ status: "running", text, thinking: false, tools: [] }}
          agentName="Dev"
          names={[]}
          handlers={{}}
          onRetryRun={() => {}}
          onDismissRun={() => {}}
          label="Conversation"
        />,
      ),
    );
    const { container: plain } = render(withHost(adapter, <MarkdownText text={text} names={[]} />));
    fireEvent.click(container.querySelector(".md a") as HTMLAnchorElement);
    fireEvent.click(plain.querySelector(".md a") as HTMLAnchorElement);
    expect(opened).toEqual([`${GW}/v1/files/ws/q3.pdf?ft=${TOKEN}`, `${GW}/v1/files/ws/q3.pdf`]);
  });

  it("opens the signed URL only on exactly the trusted origin and file route", () => {
    const href = `${GW}/v1/files/a.pdf`;
    expect(signedFileOpening(href, `${href}?ft=t`, GW)).toBe(`${href}?ft=t`);
    expect(signedFileOpening(href, `${href}?ft=t`, null)).toBe(href);
    expect(signedFileOpening(href, undefined, GW)).toBe(href);
    // The signed URL must be the shown link's own: same origin, same path, no user name.
    expect(signedFileOpening(href, "https://attacker.example/v1/files/a.pdf?ft=t", GW)).toBe(href);
    expect(signedFileOpening(href, `${GW}/v1/files/b.pdf?ft=t`, GW)).toBe(href);
    expect(signedFileOpening(href, `${GW}/v1/files/a.pdf?ft=t#x`, GW)).toBe(href);
    expect(signedFileOpening(href, "https://x@gw.example/v1/files/a.pdf?ft=t", GW)).toBe(href);
    // An origin written with a trailing slash is not the origin: nothing matches it.
    expect(signedFileOpening(href, `${href}?ft=t`, `${GW}/`)).toBe(href);
  });

  it("never shows a gateway link's token where it is not a link, or copies it", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
    const link = "[r](https://gw.example/v1/files/ws/q3.pdf)";
    const authored = [
      `\`${link}\` and [t](https://gw.example/v1/files/ws/q3.pdf "Q3") and \\${link}`,
      `# ${link.replace("[r]", "[]")}`,
      "```md",
      link,
      "```",
    ].join("\n");
    const text = delivered(authored);
    for (let n = 1; n <= text.length; n++) {
      const { container } = md(text.slice(0, n));
      expect(container.innerHTML, `prefix ${n}`).not.toContain("ft=");
      cleanup();
    }
    md(text);
    fireEvent.click(screen.getByRole("button", { name: "Copy" }));
    await act(async () => {});
    expect(writeText).toHaveBeenCalledWith("[r](https://gw.example/v1/files/ws/q3.pdf)");
    vi.unstubAllGlobals();
  });

  it("keeps parentheses that belong to a link target", () => {
    const { container } = md("[wiki](https://en.wikipedia.org/wiki/Rust_(lang)) next (aside)");
    const link = container.querySelector("a");
    expect(link?.getAttribute("href")).toBe("https://en.wikipedia.org/wiki/Rust_(lang)");
    expect(link?.getAttribute("title")).toBe("https://en.wikipedia.org/wiki/Rust_(lang)");
    expect(container.textContent).toBe("wiki next (aside)");
    cleanup();
    const { container: plain } = md("([docs](https://dewee.sh/docs))");
    expect(plain.querySelector("a")?.getAttribute("href")).toBe("https://dewee.sh/docs");
    expect(plain.textContent).toBe("(docs)");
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

/** Nothing executable or remote in the output, and every link is http or https. */
function expectInert(container: HTMLElement) {
  // The only SVG allowed is the app's own hidden icon (a done task's mark).
  expect(container.querySelector('script, img, iframe, object, embed, style, form, input, svg:not([aria-hidden="true"])')).toBeNull();
  for (const el of container.querySelectorAll("*")) {
    for (const attr of el.attributes) expect(attr.name.startsWith("on")).toBe(false);
  }
  for (const a of container.querySelectorAll("a")) expect(a.getAttribute("href") ?? "").toMatch(/^https?:\/\/[^/@]+\//);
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

  // The time bounds below are each test's own timeout, far above what linear matching needs
  // even on a slow runner; the inputs are sized so that quadratic matching would take minutes.
  it("finishes on long unmatched marks", { timeout: 30_000 }, () => {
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
  });

  it("renders a long line of unmatched brackets in time that grows with its length, not its square", { timeout: 30_000 }, () => {
    // Quadratic matching took 9 s for a third of the second line and 40 s for a third of the
    // fourth; linear matching takes well under a second for all of them.
    for (const line of ["[a ".repeat(400_000), "[".repeat(1_200_000), "[a](x(".repeat(200_000), "[a](".repeat(300_000)]) {
      const { container } = md(line);
      expect(container.querySelector("a")).toBeNull();
      expect(container.textContent).toHaveLength(line.length);
      cleanup();
    }
  });

  it("parses a long heading or table line in time that grows with its length", { timeout: 30_000 }, () => {
    // The old heading pattern took 5 s on a 4 KB line and the old delimiter-row pattern 3 s on
    // 80 KB of spaces; these lines are 25 and 5 times longer.
    const spaces = " ".repeat(100_000);
    expect(parseBlocks(`# a${spaces}b`)).toEqual([{ t: "h", level: 1, text: `a${spaces}b` }]);
    expect(parseBlocks(`# a${spaces}`)).toEqual([{ t: "h", level: 1, text: "a" }]);
    expect(parseBlocks(`a|b\n${" ".repeat(400_000)}x`)).toEqual([{ t: "p", text: `a|b\n${" ".repeat(400_000)}x` }]);
    // A line separator (U+2028) is not a line break here, and "." would not match it.
    expect(parseBlocks(`# ${spaces} x`)).toEqual([{ t: "h", level: 1, text: "x" }]);
    expect(parseBlocks(`${"`".repeat(100_000)} `)).toEqual([{ t: "code", lang: "", text: "" }]);
    expect(parseBlocks(`- ${spaces}a `)).toHaveLength(1);
    expect(parseBlocks(`1. ${spaces}a `)).toHaveLength(1);
    const wide = " ".repeat(400_000);
    expect(parseBlocks(`a|b\n|${wide}---|---${wide}|`)).toEqual([{ t: "table", head: ["a", "b"], rows: [] }]);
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

  it("leaves underscores inside a Vietnamese word or file name as typed", () => {
    // The second line types "hồ" with combining marks (NFD), as some keyboards do.
    const typed = ["hồ_sơ_đã_ký.pdf", "hồ_sơ_đã", "giá_trị_đẹp", "giá__trị__đẹp", "bảng_lương_2024_tháng_1.xlsx"];
    const { container } = md(typed.join("\n\n"));
    expect(container.querySelector("em, strong")).toBeNull();
    expect([...container.querySelectorAll("p")].map((p) => p.textContent)).toEqual(typed);
    cleanup();
    const { container: marked } = md("Đây là __đậm__ và _nghiêng_.");
    expect(marked.querySelector("strong")?.textContent).toBe("đậm");
    expect(marked.querySelector("em")?.textContent).toBe("nghiêng");
  });

  it("keeps italic made with single stars inside bold", () => {
    const { container } = md("**bold *nested* text** and **a * b**");
    const strong = container.querySelectorAll("strong");
    expect(strong[0]?.textContent).toBe("bold nested text");
    expect(strong[0]?.querySelector("em")?.textContent).toBe("nested");
    expect(strong[1]?.textContent).toBe("a * b");
    expect(container.textContent).not.toContain("**");
  });

  it("makes a table only when the delimiter row has a pipe and as many cells as the header", () => {
    const { container } = md("x | y\n---\n\na|b\n-\n\n| one |\n|---|\n| 1 |");
    expect(container.querySelectorAll("table")).toHaveLength(1);
    expect(screen.getByRole("columnheader", { name: "one" })).toBeTruthy();
    expect(container.querySelectorAll("hr")).toHaveLength(1);
    expect([...container.querySelectorAll(".md > p")].map((p) => p.textContent)).toEqual(["x | y", "a|b\n-"]);
  });

  it("lets only a list counting from 1 interrupt a paragraph", () => {
    const { container } = md("I was born in\n1990. Then I moved\n\nSteps:\n1. one\n2. two\n\nWait\n- bullet");
    expect(container.querySelectorAll("ol")).toHaveLength(1);
    expect(container.querySelector("ol")?.getAttribute("start")).toBe("1");
    expect(container.querySelector("p")?.textContent).toBe("I was born in\n1990. Then I moved");
    expect(container.querySelectorAll("ul > li")).toHaveLength(1);
  });

  it("drops a heading's closing # run only when it stands apart", () => {
    expect(parseBlocks("## Title ##\n# C#\n### ###\n#hashtag")).toEqual([
      { t: "h", level: 2, text: "Title" },
      { t: "h", level: 1, text: "C#" },
      { t: "p", text: "#hashtag" },
    ]);
  });

  it("shows nothing for a heading with no text, as one does while it streams in", () => {
    expect(parseBlocks("# ")).toEqual([]);
    expect(parseBlocks("Intro\n\n## \t\n\n# #\n\nBody")).toEqual([
      { t: "p", text: "Intro" },
      { t: "p", text: "Body" },
    ]);
    const { container } = md("- # \n\n> ## \n\n###  ");
    expect(container.querySelector(".md-h")).toBeNull();
    expect(container.textContent).toBe("");
    cleanup();
    const { container: done } = md("# Plan");
    expect(done.querySelector(".md-h")?.textContent).toBe("Plan");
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
    expect(await screen.findByText("Copied")).toBeTruthy();
    // Said once: in the status line, while the button keeps its name.
    expect(screen.getByRole("status").textContent).toBe("Copied");
    expect(screen.getByRole("button").textContent).toBe("Copy");
  });

  it("shows a second copy's outcome for its own full two seconds", async () => {
    vi.useFakeTimers();
    try {
      vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText: vi.fn().mockResolvedValue(undefined) } });
      md("```\nx\n```");
      const click = async () => {
        await act(async () => {
          fireEvent.click(screen.getByRole("button", { name: "Copy" }));
        });
      };
      await click();
      expect(screen.getByRole("status").textContent).toBe("Copied");
      act(() => vi.advanceTimersByTime(1500));
      await click();
      act(() => vi.advanceTimersByTime(1500));
      expect(screen.getByRole("status").textContent).toBe("Copied");
      act(() => vi.advanceTimersByTime(600));
      expect(screen.getByRole("status").textContent).toBe("");
    } finally {
      vi.useRealTimers();
    }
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
    expect(await screen.findByText("Không sao chép được")).toBeTruthy();
    expect(screen.getByRole("status").textContent).toBe("Không sao chép được");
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
