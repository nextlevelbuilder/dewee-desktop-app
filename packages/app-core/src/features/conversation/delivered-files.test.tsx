// @vitest-environment jsdom
import {
  type AgentEvent,
  createCapabilities,
  createFixtureTransport,
  createPreferences,
  type HistoryAttachment,
  memoryStorage,
  toAgentEvent,
} from "@dewee/core";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type AgentFileOutcome, type AgentFileRequest, RuntimeProvider } from "../../runtime";
import { type SignInAdapter, SignInAdapterProvider, type SignInSession } from "../start/sign-in-adapter";
import { type ChatAction, type ChatState, chatReducer, initialChatState, visibleMessages } from "./chat-reducer";
import { AgentFileOpening, spokenText } from "./markdown-text";
import { MessageItem } from "./message-item";
import { MessageList } from "./message-list";
import { parseHistory } from "./parse";
import type { ChatMessage } from "./types";

const TOKEN = "a_B-9.1767225600.0b7c1f0e-7f4a";
const PATH = "/v1/files/app/u_1/qa-391-open.txt";
const KEY = "agent:helper:app:direct:u_1";
const SCOPE = { workspaceId: "ws_1", sessionKey: KEY };
const FILE: HistoryAttachment = { kind: "document", name: "qa-391-open.txt", mimeType: "text/plain", path: PATH };

type Opener = (r: AgentFileRequest) => Promise<AgentFileOutcome>;

/** The run's end as the server sends it today, through the shared relay parsing every host uses. */
function completed(content: string, media: unknown[]): AgentEvent {
  const frame = toAgentEvent({ event: "message.completed", data: { message: { content }, media } }, { sessionKey: KEY, agentId: "helper" });
  return frame as unknown as AgentEvent;
}

const ev = (event: AgentEvent): ChatAction => ({
  type: "event",
  event: { ...event, sessionKey: KEY },
  sessionKey: KEY,
  agentName: "Super Agent",
  at: 1000,
});
const history = (messages: ChatMessage[]): ChatAction => ({ type: "history", messages });
const reduce = (state: ChatState, ...actions: ChatAction[]) => actions.reduce(chatReducer, state);
const agentRow = (id: string, text: string, attachments?: HistoryAttachment[]): ChatMessage => ({
  id,
  author: { kind: "agent", name: "Super Agent" },
  text,
  at: 1,
  ...(attachments ? { attachments } : {}),
});

describe("files a run delivered, in the conversation's state", () => {
  const signedMedia = [{ path: `${PATH}?ft=${TOKEN}`, content_type: "text/plain", size: 12 }];

  it("keeps them on the reply the run ends with, by a path without the token", () => {
    const s = reduce(initialChatState, history([]), ev({ type: "run.started" }), ev(completed("Saved it.", signedMedia)));
    expect(s.local[0]?.attachments).toEqual([FILE]);
    expect(JSON.stringify(s)).not.toContain("ft=");
  });

  it("keeps a reply that only delivered files, until history lists them", () => {
    let s = reduce(initialChatState, history([]), ev({ type: "run.started" }), ev(completed("", signedMedia)));
    expect(s.local).toHaveLength(1);
    expect(s.local[0]).toMatchObject({ text: "", attachments: [FILE] });
    // A server that lists no files in history: the reply stays.
    s = reduce(s, history([agentRow("h1", "")]));
    expect(visibleMessages(s).at(-1)?.attachments).toEqual([FILE]);
    // Once history lists them, history's copy is the one shown.
    s = reduce(s, history([agentRow("h1", "", [FILE])]));
    expect(s.local).toHaveLength(0);
    expect(visibleMessages(s)).toHaveLength(1);
  });

  it("carries a streamed reply's files onto its history copy when history does not list them", () => {
    let s = reduce(initialChatState, history([agentRow("h0", "Saved it.")]));
    s = reduce(s, ev({ type: "run.started" }), ev(completed("Saved it.", signedMedia)));
    s = reduce(s, history([agentRow("h0", "Saved it."), agentRow("h1", "Saved it.")]));
    const shown = visibleMessages(s);
    expect(shown).toHaveLength(2);
    // The copy new since the reply, never the earlier reply with the same words.
    expect(shown[0]?.attachments).toBeUndefined();
    expect(shown[1]?.attachments).toEqual([FILE]);
  });

  it("never keeps a reply of files only below a newer message", () => {
    let s = reduce(initialChatState, history([]), ev({ type: "run.started" }), ev(completed("", signedMedia)));
    s = reduce(s, { type: "send", id: "u2", text: "next", at: 2000, author: { kind: "me", name: "Duy" }, queued: false });
    s = reduce(s, ev({ type: "run.started" }), ev(completed("Second answer", [])));
    // A server that lists no files in history holds no row for the reply of files only.
    s = reduce(s, history([{ id: "h2", author: { kind: "me", name: "Duy" }, text: "next", at: 2 }, agentRow("h3", "Second answer")]));
    expect(visibleMessages(s).map((m) => m.text)).toEqual(["next", "Second answer"]);
    expect(s.local.filter((m) => m.author.kind === "agent")).toHaveLength(0);
  });

  it("carries a reply's files onto its copy in a conversation whose history was never read before it", () => {
    let s = reduce(initialChatState, ev({ type: "run.started" }), ev(completed("Saved it.", signedMedia)));
    s = reduce(s, history([{ id: "h0", author: { kind: "me", name: "Duy" }, text: "save it", at: 1 }, agentRow("h1", "Saved it.")]));
    expect(visibleMessages(s)[1]?.attachments).toEqual([FILE]);
    // With an earlier reply of the same words, which copy is its own cannot be told: neither gets them.
    let again = reduce(initialChatState, ev({ type: "run.started" }), ev(completed("Saved it.", signedMedia)));
    again = reduce(again, history([agentRow("h0", "Saved it."), agentRow("h1", "Saved it.")]));
    expect(visibleMessages(again).map((m) => m.attachments)).toEqual([undefined, undefined]);
  });

  it("keeps history's own list when it has one, never adding the files twice", () => {
    let s = reduce(initialChatState, history([]), ev({ type: "run.started" }), ev(completed("Saved it.", signedMedia)));
    s = reduce(s, history([agentRow("h1", "Saved it.", [FILE])]));
    expect(visibleMessages(s)[0]?.attachments).toEqual([FILE]);
  });

  it("reads history's files with their paths for an agent's turn only", () => {
    const rows = parseHistory([
      { id: "1", role: "assistant", content: "", attachments: [FILE] },
      { id: "2", role: "user", content: "mine", attachments: [FILE] },
    ]);
    expect(rows[0]?.attachments).toEqual([FILE]);
    expect(rows[1]?.attachments).toEqual([{ kind: "document", name: "qa-391-open.txt", mimeType: "text/plain" }]);
  });
});

function runtimeWith(openAgentFile: Opener | undefined) {
  return {
    platform: "web" as const,
    demo: false,
    transport: createFixtureTransport({}),
    capabilities: createCapabilities({ chat: "live", "agent-files": "live" }),
    preferences: createPreferences(memoryStorage(), "en"),
    openExternal: vi.fn(),
    openAgentFile,
  };
}

function wrap(node: ReactNode, opts: { open?: Opener | null; scope?: typeof SCOPE | null } = {}) {
  const open = opts.open === null ? undefined : (opts.open ?? vi.fn<Opener>(async () => ({ outcome: "opened" })));
  return {
    open,
    node: (
      <RuntimeProvider runtime={runtimeWith(open)}>
        <AgentFileOpening.Provider value={opts.scope === undefined ? SCOPE : opts.scope}>{node}</AgentFileOpening.Provider>
      </RuntimeProvider>
    ),
  };
}

/** Every attribute value in the rendered tree, and its text. */
function everything(container: HTMLElement): string {
  const attrs = [...container.querySelectorAll("*")].flatMap((el) => [...el.attributes].map((a) => `${a.name}=${a.value}`));
  return `${attrs.join("\n")}\n${container.textContent}`;
}

const item = (m: ChatMessage) => <MessageItem m={m} names={[]} handlers={{}} />;

describe("files a run delivered, under the agent's message", () => {
  afterEach(cleanup);

  it("shows each as a button named after the file that opens it by its path, which is never in the page", async () => {
    const { node, open } = wrap(item(agentRow("1", "Saved it.", [FILE])));
    const { container } = render(node);
    const button = screen.getByRole("button", { name: "Open qa-391-open.txt" });
    expect([...button.attributes].map((a) => a.name).sort()).toEqual(["aria-label", "class", "type"]);
    expect(everything(container)).not.toContain("/v1/files");
    await act(async () => fireEvent.click(button));
    expect(open).toHaveBeenCalledWith({ ...SCOPE, path: PATH, label: "qa-391-open.txt" });
    expect(container.querySelector('[role="status"]')).toBeTruthy();
  });

  it("shows a reply of files only", () => {
    const { node } = wrap(item(agentRow("1", "", [FILE])));
    render(node);
    expect(screen.getByRole("button", { name: "Open qa-391-open.txt" })).toBeTruthy();
  });

  it("shows a file once when the text already links it", () => {
    for (const text of [`Here: [the file](${PATH}).`, `Saved to ${PATH}.`]) {
      const { node } = wrap(item(agentRow("1", text, [FILE])));
      render(node);
      expect(screen.getAllByRole("button")).toHaveLength(1);
      cleanup();
    }
  });

  it("shows a file once when the text links it on exactly the signed-in server's origin", async () => {
    const session = {
      status: "signed-in",
      account: {
        id: "a",
        user: { id: "u1", name: "Lan" },
        workspace: null,
        server: "self-hosted",
        where: "gw.example",
        origin: "https://gw.example",
      },
    } as SignInSession;
    const adapter = { getSession: () => session, subscribe: () => () => {} } as unknown as SignInAdapter;
    for (const [text, buttons] of [
      [`Here: [the file](https://gw.example${PATH}).`, 1],
      [`Here: [the file](https://other.example${PATH}).`, 1],
    ] as const) {
      const { node, open } = wrap(<SignInAdapterProvider adapter={adapter}>{item(agentRow("1", text, [FILE]))}</SignInAdapterProvider>);
      render(node);
      expect(screen.getAllByRole("button")).toHaveLength(buttons);
      await act(async () => fireEvent.click(screen.getAllByRole("button")[0] as HTMLElement));
      expect(open).toHaveBeenCalledWith(expect.objectContaining({ path: PATH }));
      cleanup();
    }
  });

  it("still shows its control when the text names the path only as code or inside another URL", () => {
    for (const text of [`Saved to \`${PATH}\`.`, `Saved to https://gw.example${PATH}`, `Saved to ${PATH}.bak`]) {
      const { node } = wrap(item(agentRow("1", text, [FILE])));
      render(node);
      expect(screen.getByRole("button", { name: "Open qa-391-open.txt" })).toBeTruthy();
      cleanup();
    }
  });

  it("keeps it a named card where files cannot be opened: no scope, no host support, or not an agent's message", () => {
    for (const [m, opts] of [
      [agentRow("1", "Saved it.", [FILE]), { scope: null }],
      [agentRow("1", "Saved it.", [FILE]), { open: null }],
      [{ ...agentRow("1", "mine", [FILE]), author: { kind: "me", name: "Duy" } }, {}],
    ] as const) {
      const { node } = wrap(item(m as ChatMessage), opts as { scope?: null; open?: null });
      const { container } = render(node);
      expect(screen.queryByRole("button", { name: /qa-391/ })).toBeNull();
      expect(screen.getByText(/qa-391-open\.txt/)).toBeTruthy();
      expect(everything(container)).not.toContain("/v1/files");
      cleanup();
    }
  });
});

describe("what a screen reader hears of a new message", () => {
  afterEach(cleanup);

  it("is plain words: no marks, and a file by its name, never its path or token", () => {
    expect(spokenText(`**Done.** See [the report](${PATH}?ft=${TOKEN}) and \`${PATH}\`.`)).toBe(
      "Done. See the report and qa-391-open.txt .",
    );
    expect(spokenText(`# Title\n- item one\n> quoted https://gw.example${PATH}?ft=${TOKEN}`)).toBe("Title item one quoted qa-391-open.txt");
    expect(spokenText("| a | b |\n|---|---|\n| 1 | 2 |")).toBe("a b 1 2");
    expect(spokenText("snake_case and __init__.py stay")).toBe("snake_case and __init__.py stay");
  });

  function list(messages: ChatMessage[]) {
    return wrap(
      <MessageList
        messages={messages}
        compact={false}
        run={null}
        agentName="Agent"
        names={[]}
        handlers={{}}
        onRetryRun={() => {}}
        onDismissRun={() => {}}
        label="Conversation"
      />,
    ).node;
  }

  it("announces a reply's words without its marks or paths, and a reply of files only by their names", () => {
    const first = agentRow("0", "Hi");
    const view = render(list([first]));
    const live = () => view.container.querySelector('[aria-live="polite"]')?.textContent ?? "";
    view.rerender(list([first, agentRow("1", `**Saved** to [qa](${PATH}?ft=${TOKEN})`)]));
    expect(live()).toBe("Super Agent: Saved to qa");
    view.rerender(list([first, agentRow("1", "x"), agentRow("2", "", [FILE])]));
    expect(live()).toBe("Super Agent: qa-391-open.txt");
    expect(live()).not.toContain("/v1/files");
    expect(live()).not.toContain("ft=");
  });
});
