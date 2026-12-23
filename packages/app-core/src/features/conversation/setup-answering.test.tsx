// @vitest-environment jsdom
import {
  type Availability,
  type ConnectionState,
  createCapabilities,
  createFixtureTransport,
  createPreferences,
  Emitter,
  type FixtureHandler,
  type Locale,
  memoryStorage,
  RpcError,
  type Transport,
} from "@dewee/core";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RuntimeProvider } from "../../runtime";
import { useSession } from "../../shell/session";
import { type SignInAdapter, SignInAdapterProvider } from "../start/sign-in-adapter";
import { ConversationView } from "./conversation-view";
import { parseHistoryPage } from "./parse";
import { parseListedCard, parseSetupList, trustedConsoleUrl } from "./setup-card";
import { fileAccepted } from "./setup-card-form";
import { setupCardMessages } from "./setup-card-messages";
import { discardUnsettled } from "./unsettled";
import { useChatSession } from "./use-chat-session";

const KEY = "agent:helper:app:direct:usr-1-0001";
const OTHER_KEY = "agent:helper:app:direct:usr-1-0002";
const ID = "00000000-0000-4000-8000-0000000000a1";
const CLOUD = "https://app.dewee.sh";
const NOW = "2026-12-22T08:00:00Z";
const CARD = {
  schema: "dewee.ui-action.v1",
  id: ID,
  kind: "choice_request",
  status: "pending",
  title: "Which tone should replies use?",
  payload: {
    purpose: "reply_tone",
    options: [
      { id: "friendly", label: "Friendly" },
      { id: "formal", label: "Formal", description: "For customers" },
    ],
  },
  created_at: NOW,
  expires_at: "2099-12-22T08:00:00Z",
  session_key: KEY,
  attempt_count: 0,
};
type Card = Record<string, unknown>;
const card = (over: Card = {}): Card => ({ ...CARD, ...over });
const DONE = card({ status: "resolved", result: { selected: ["friendly"] }, resolved_at: NOW });
const refusal = (relayCode: string, code = "INVALID_REQUEST", more: object = {}) =>
  new RpcError({ code, message: "server words", details: { relayCode, ...more } });

let openExternal = vi.fn();

function Conversation({ sessionKey, own = true }: { sessionKey: string; own?: boolean }) {
  const model = useChatSession({ agentId: "helper", sessionKey, agentName: "Helper", ownSession: own });
  return (
    <ConversationView
      model={model}
      header={null}
      agentName="Helper"
      names={[]}
      draftKey={sessionKey}
      placeholder=""
      emptyBody=""
      label="Conversation"
    />
  );
}

/** A server holding `cards`; `respond` answers one. */
async function open(
  options: {
    cards?: Card[];
    list?: FixtureHandler;
    respond?: FixtureHandler;
    send?: FixtureHandler;
    upload?: FixtureHandler;
    history?: unknown[];
    feature?: Availability;
    locale?: Locale;
    own?: boolean;
  } = {},
) {
  const server = { cards: options.cards ?? [CARD as Card] };
  const list = vi.fn(options.list ?? (() => ({ actions: server.cards })));
  const respond = vi.fn(
    options.respond ??
      (() => {
        server.cards = [DONE];
        return { action: DONE, replayed: false, continuation: { session_key: KEY, agent_key: "helper", setup_action_id: ID } };
      }),
  );
  const send = vi.fn(options.send ?? (() => ({})));
  let emit: (event: string, payload: unknown) => void = () => {};
  const base = createFixtureTransport({
    "chat.history": (_p, e) => {
      emit = e;
      return { messages: options.history ?? [] };
    },
    "chat.session.status": () => ({ running: false }),
    "setup.actions.list": list,
    "setup.actions.respond": respond,
    "chat.send": send,
    ...(options.upload ? { "chat.media.upload": options.upload } : {}),
  });
  const states = new Emitter<ConnectionState>();
  let state: ConnectionState = "connected";
  const transport: Transport = { ...base, state: () => state, onState: (l) => states.on(l) };
  const session = {
    status: "signed-in",
    account: { origin: CLOUD, user: { id: "me", name: "Duy" }, workspace: { id: "ws1", name: "Acme" } },
  };
  const adapter = { getSession: () => session, subscribe: () => () => {} } as unknown as SignInAdapter;
  const capabilities = createCapabilities({
    chat: "live",
    "run-status": "live",
    "setup-actions": options.feature ?? "live",
    ...(options.upload ? { attachments: "live" as const } : {}),
  });
  const preferences = createPreferences(memoryStorage(), options.locale ?? "en");
  const tree = (sessionKey: string) => (
    <MemoryRouter>
      <RuntimeProvider runtime={{ platform: "web", demo: false, transport, capabilities, preferences, openExternal }}>
        <SignInAdapterProvider adapter={adapter}>
          <Conversation sessionKey={sessionKey} own={options.own} />
        </SignInAdapterProvider>
      </RuntimeProvider>
    </MemoryRouter>
  );
  const view = render(tree(KEY));
  return {
    ...view,
    server,
    list,
    respond,
    send,
    emit: (payload: object) => act(() => emit("agent", { sessionKey: KEY, agentId: "helper", ...payload })),
    go: (sessionKey: string) => view.rerender(tree(sessionKey)),
    connection: (s: ConnectionState) =>
      act(() => {
        state = s;
        states.emit(s);
      }),
  };
}

const region = () => screen.findByRole("region", { name: CARD.title });
const press = (name: string | RegExp) => fireEvent.click(screen.getByRole("button", { name }));
const pick = async (name = "Friendly") => fireEvent.click(await screen.findByRole("radio", { name }));
const flush = () => act(async () => void (await new Promise((r) => setTimeout(r, 20))));
/** A handler's promise the test settles itself. */
function deferred<T = unknown>() {
  let resolve: (v: T) => void = () => {};
  let reject: (e: unknown) => void = () => {};
  const promise = new Promise<T>((a, b) => {
    resolve = a;
    reject = b;
  });
  return { promise, resolve, reject };
}

beforeEach(() => {
  openExternal = vi.fn();
  useSession.getState().setSession({ id: "me", name: "Duy" }, { id: "ws1", name: "Acme" });
});
afterEach(() => {
  cleanup();
  discardUnsettled();
  vi.useRealTimers();
  useSession.setState({ workspace: null } as never);
});

describe("answering a question", () => {
  it("shows its choices, sends the picked one once, shows the stored answer and hands it to the agent once", async () => {
    const s = await open();
    await pick();
    press("Send answer");
    press("Send answer");
    expect(await screen.findByText("Answer: Friendly")).toBeTruthy();
    expect(screen.queryByRole("radio")).toBeNull();
    expect(s.respond).toHaveBeenCalledTimes(1);
    expect(s.respond.mock.calls[0]?.[0]).toEqual({ actionId: ID, response: { selected: ["friendly"] } });
    await waitFor(() => expect(s.send).toHaveBeenCalledTimes(1));
    expect(s.send.mock.calls[0]?.[0]).toEqual({ agentId: "helper", sessionKey: KEY, message: "", stream: true, setupActionId: ID });
    await flush();
    expect(s.send).toHaveBeenCalledTimes(1);
  });

  it("sends one answer for two presses that arrive before the screen changes", async () => {
    const s = await open();
    await pick();
    const button = screen.getByRole("button", { name: "Send answer" });
    act(() => {
      button.click();
      button.click();
    });
    expect(await screen.findByText("Answer: Friendly")).toBeTruthy();
    expect(s.respond).toHaveBeenCalledTimes(1);
  });

  it("sends nothing until something is picked", async () => {
    const s = await open();
    await region();
    const send = await screen.findByRole("button", { name: "Send answer" });
    expect(send.getAttribute("aria-disabled")).toBe("true");
    press("Send answer");
    await flush();
    expect(s.respond).not.toHaveBeenCalled();
  });

  it("takes several choices in the card's order, and words of the person's own", async () => {
    const payload = { ...CARD.payload, multi: true, allow_free_text: true, suggested: ["formal"] };
    const s = await open({ cards: [card({ payload })] });
    expect((await screen.findByRole<HTMLInputElement>("checkbox", { name: /Formal/ })).checked).toBe(true);
    fireEvent.click(screen.getByRole("checkbox", { name: "Friendly" }));
    fireEvent.change(screen.getByLabelText("Your own answer"), { target: { value: " and short " } });
    expect(screen.getByText("Don't type passwords or keys here.")).toBeTruthy();
    press("Send answer");
    await waitFor(() => expect(s.respond).toHaveBeenCalledTimes(1));
    expect(s.respond.mock.calls[0]?.[0]).toEqual({
      actionId: ID,
      response: { selected: ["friendly", "formal"], free_text: "and short" },
    });
  });

  it("keeps focus on the card when its fields go", async () => {
    await open();
    await pick();
    const send = screen.getByRole("button", { name: "Send answer" });
    send.focus();
    fireEvent.click(send);
    await screen.findByText("Answer: Friendly");
    expect(document.activeElement).toBe(await region());
  });

  it("waits for the run in flight before handing over", async () => {
    const s = await open();
    await pick();
    s.emit({ type: "run.started", runId: "r1" });
    press("Send answer");
    expect(await screen.findByText("The agent gets your answer once it is free.")).toBeTruthy();
    expect(s.send).not.toHaveBeenCalled();
    s.emit({ type: "run.completed", runId: "r1", payload: { content: "ok" } });
    await waitFor(() => expect(s.send).toHaveBeenCalledTimes(1));
  });

  it("hands over once when the connection drops and returns before the agent took it", async () => {
    const sent = deferred();
    const s = await open({ send: () => sent.promise });
    await pick();
    press("Send answer");
    await waitFor(() => expect(s.send).toHaveBeenCalledTimes(1));
    s.connection("connecting");
    s.connection("connected");
    await flush();
    expect(s.send).toHaveBeenCalledTimes(1);
    sent.resolve({});
    await flush();
    expect(s.send).toHaveBeenCalledTimes(1);
  });

  it("hands over only this card, to this conversation's agent", async () => {
    for (const over of [{ session_key: OTHER_KEY }, { agent_key: "other" }, { setup_action_id: "00000000-0000-4000-8000-0000000000a2" }]) {
      const continuation = { session_key: KEY, agent_key: "helper", setup_action_id: ID, ...over };
      const s = await open({
        respond: () => {
          s.server.cards = [DONE];
          return { action: DONE, replayed: false, continuation };
        },
      });
      await pick();
      press("Send answer");
      await screen.findByText("Answer: Friendly");
      await flush();
      expect(s.send).not.toHaveBeenCalled();
      cleanup();
    }
  });

  it("offers the hand-over again when it failed, and is calm when the agent already has the answer", async () => {
    let fail: unknown = refusal("run_in_progress", "UNAVAILABLE");
    const s = await open({
      send: () => {
        if (fail) throw fail;
        return {};
      },
    });
    await pick();
    press("Send answer");
    expect(await screen.findByText("The agent may not have this answer yet.")).toBeTruthy();
    expect(s.send).toHaveBeenCalledTimes(1);
    fail = refusal("setup_result_delivered", "UNAVAILABLE");
    press("Tell the agent");
    expect(await screen.findByText(/its reply didn't finish/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Tell the agent" })).toBeNull();
    expect(s.send).toHaveBeenCalledTimes(2);
  });

  it("never offers to ask the person's earlier message again after a handed-over run fails", async () => {
    const s = await open({ history: [{ role: "user", content: "set me up" }] });
    await pick();
    press("Send answer");
    await waitFor(() => expect(s.send).toHaveBeenCalledTimes(1));
    s.emit({ type: "run.started", runId: "r9" });
    s.emit({ type: "run.failed", runId: "r9", payload: { message: "x", code: "setup_result_delivered" } });
    expect(await screen.findByRole("button", { name: "Dismiss" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Ask again/ })).toBeNull();
  });
});

describe("an answer that was not taken", () => {
  it("reads the card again after an unknown outcome, and never says it failed or sends it again by itself", async () => {
    const s = await open({
      respond: () => {
        throw refusal("decision_outcome_unknown", "UNAVAILABLE");
      },
    });
    await pick();
    const reads = s.list.mock.calls.length;
    press("Send answer");
    expect(await screen.findByText(/didn't confirm your answer, and the card is still open/)).toBeTruthy();
    expect(s.list.mock.calls.length).toBe(reads + 1);
    expect((await region()).textContent).not.toMatch(/fail|saved|server words/i);
    await flush();
    expect(s.respond).toHaveBeenCalledTimes(1);
    press("Send answer");
    await waitFor(() => expect(s.respond).toHaveBeenCalledTimes(2));
  });

  it("shows the stored answer when the unknown outcome turns out to be a yes", async () => {
    const s = await open({
      respond: () => {
        s.server.cards = [DONE];
        throw refusal("decision_outcome_unknown", "UNAVAILABLE");
      },
    });
    await pick();
    press("Send answer");
    expect(await screen.findByText("Answer: Friendly")).toBeTruthy();
    expect(screen.getByText("The agent may not have this answer yet.")).toBeTruthy();
    expect(s.send).not.toHaveBeenCalled();
  });

  it("offers only a check while the card cannot be read either", async () => {
    let down = false;
    const s = await open({
      list: () => {
        if (down) throw new RpcError({ code: "UNAVAILABLE", message: "x" });
        return { actions: [CARD] };
      },
      respond: () => {
        down = true;
        throw new RpcError({ code: "UNAVAILABLE", message: "x" });
      },
    });
    await pick();
    press("Send answer");
    await screen.findByText(/couldn't be read again/);
    expect(screen.queryByRole("button", { name: "Send answer" })).toBeNull();
    down = false;
    press("Check again");
    expect(await screen.findByRole("button", { name: "Send answer" })).toBeTruthy();
    expect(screen.getByRole<HTMLInputElement>("radio", { name: "Friendly" }).checked).toBe(true);
    expect(s.respond).toHaveBeenCalledTimes(1);
  });

  it("shows what someone else answered first", async () => {
    for (const code of ["action_closed", "response_conflict", "conflict", "action_in_progress"]) {
      const s = await open({
        respond: () => {
          s.server.cards = [card({ status: "resolved", result: { selected: ["formal"] } })];
          throw refusal(code);
        },
      });
      await pick();
      press("Send answer");
      expect(await screen.findByText("Answer: Formal"), code).toBeTruthy();
      expect(screen.getByText("This card was already answered or closed.")).toBeTruthy();
      expect(s.send).not.toHaveBeenCalled();
      cleanup();
    }
  });

  it.each([
    [refusal("forbidden", "PERMISSION_DENIED"), /Only a workspace owner or admin/, false],
    [refusal("scope_required", "PERMISSION_DENIED"), /Sign in again to answer/, false],
    [refusal("not_found", "NOT_FOUND"), /no longer available/, false],
    [refusal("client_unavailable", "NOT_FOUND"), /doesn't take answers in this app/, false],
    [new RpcError({ code: "REQUEST_TOO_LARGE", message: "x" }), /too long/, true],
    [refusal("invalid_request"), /leave out passwords and keys/, true],
  ])("explains %s and gives the next step", async (error, words, again) => {
    await open({
      respond: () => {
        throw error;
      },
    });
    await pick();
    press("Send answer");
    expect(await screen.findByText(words)).toBeTruthy();
    expect(!!screen.queryByRole("button", { name: "Send answer" })).toBe(again);
    expect(screen.getByRole("link", { name: /Dewee console/ })).toBeTruthy();
    expect((await region()).textContent).not.toContain("server words");
  });

  it("holds the next try for a rate limit's wait", async () => {
    const s = await open({
      respond: () => {
        throw new RpcError({ code: "RATE_LIMITED", message: "x", retryable: true, retryAfterMs: 30_000 });
      },
    });
    await pick();
    press("Send answer");
    expect(await screen.findByText(/Too many requests/)).toBeTruthy();
    press("Send answer");
    await flush();
    expect(s.respond).toHaveBeenCalledTimes(1);
  });

  it("opens the console at the server's link only on the console's own origin", async () => {
    const good = `${CLOUD}/workspaces/ws1/chat?session=x`;
    for (const [named, used] of [
      [good, good],
      ["https://evil.example/x", `${CLOUD}/workspaces/ws1/chat?session=${encodeURIComponent(KEY)}`],
    ] as const) {
      await open({
        respond: () => {
          throw refusal("console_required", "INVALID_REQUEST", { console_url: named });
        },
      });
      await pick();
      press("Send answer");
      expect(await screen.findByText("This one is finished in the Dewee console.")).toBeTruthy();
      fireEvent.click(await screen.findByRole("link", { name: "Continue in the Dewee console" }));
      expect(openExternal).toHaveBeenLastCalledWith(used);
      cleanup();
    }
  });
});

describe("the conversation's cards", () => {
  it("come back after a reload, below the message stored before them", async () => {
    const at = (m: number) => new Date(Date.parse(NOW) + m * 60_000).toISOString();
    await open({
      history: [
        { role: "user", content: "set me up", createdAt: at(-2) },
        { role: "assistant", content: "Pick one", createdAt: at(1) },
      ],
    });
    await region();
    const log = screen.getAllByRole("region", { name: "Conversation" })[1]?.textContent ?? "";
    expect(log.indexOf("set me up")).toBeLessThan(log.indexOf(CARD.title));
    expect(log.indexOf(CARD.title)).toBeLessThan(log.indexOf("Pick one"));
  });

  it("stand below every message when the messages carry no times", async () => {
    await open({ history: [{ role: "user", content: "set me up" }] });
    await region();
    const log = screen.getAllByRole("region", { name: "Conversation" })[1]?.textContent ?? "";
    expect(log.indexOf("set me up")).toBeLessThan(log.indexOf(CARD.title));
  });

  it("follow an answer given in another window", async () => {
    const s = await open();
    await screen.findByRole("radio", { name: "Friendly" });
    s.server.cards = [DONE];
    s.connection("connecting");
    s.connection("connected");
    expect(await screen.findByText("Answer: Friendly")).toBeTruthy();
    expect(s.send).not.toHaveBeenCalled();
  });

  it("are not asked for without the capability, or outside the person's own conversation", async () => {
    for (const o of [{ feature: "gated" as const }, { feature: "dark" as const }, { feature: "demo" as const }, { own: false }]) {
      const s = await open(o);
      await flush();
      expect(s.list).not.toHaveBeenCalled();
      expect(screen.queryByText(CARD.title)).toBeNull();
      cleanup();
    }
  });

  it("drop a late reply once another conversation is open", async () => {
    const late = deferred();
    const s = await open({ respond: () => late.promise, list: (p) => ({ actions: (p as Card).sessionKey === KEY ? [CARD] : [] }) });
    await pick();
    press("Send answer");
    s.go(OTHER_KEY);
    await act(async () =>
      late.resolve({ action: DONE, replayed: false, continuation: { session_key: KEY, agent_key: "helper", setup_action_id: ID } }),
    );
    await flush();
    expect(s.send).not.toHaveBeenCalled();
    expect(screen.queryByText(CARD.title)).toBeNull();
  });

  it("are read on a timer, sooner while one waits, and not within a rate limit's wait", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let limited = false;
    let cards: Card[] = [CARD];
    const s = await open({
      list: () => {
        if (limited) throw new RpcError({ code: "RATE_LIMITED", message: "x", retryAfterMs: 100_000 });
        return { actions: cards };
      },
    });
    await screen.findByRole("radio", { name: "Friendly" });
    expect(s.list).toHaveBeenCalledTimes(1);
    await act(() => vi.advanceTimersByTimeAsync(15_100));
    expect(s.list).toHaveBeenCalledTimes(2);
    limited = true;
    await act(() => vi.advanceTimersByTimeAsync(15_100));
    expect(s.list).toHaveBeenCalledTimes(3);
    s.connection("connecting");
    s.connection("connected");
    await act(() => vi.advanceTimersByTimeAsync(90_000));
    expect(s.list).toHaveBeenCalledTimes(3);
    limited = false;
    cards = [DONE];
    await act(() => vi.advanceTimersByTimeAsync(25_000));
    expect(s.list).toHaveBeenCalledTimes(4);
    await act(() => vi.advanceTimersByTimeAsync(30_000));
    expect(s.list).toHaveBeenCalledTimes(4);
    s.unmount();
    await act(() => vi.advanceTimersByTimeAsync(200_000));
    expect(s.list).toHaveBeenCalledTimes(4);
  });

  it("are not read on a timer while the page is hidden", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const s = await open();
    await screen.findByRole("radio", { name: "Friendly" });
    const hidden = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    window.dispatchEvent(new Event("visibilitychange"));
    await act(() => vi.advanceTimersByTimeAsync(130_000));
    expect(s.list).toHaveBeenCalledTimes(1);
    hidden.mockRestore();
    window.dispatchEvent(new Event("visibilitychange"));
    await act(() => vi.advanceTimersByTimeAsync(10));
    expect(s.list).toHaveBeenCalledTimes(2);
  });

  it("leave the screen once the server withdraws them", async () => {
    let off = false;
    const s = await open({
      list: () => {
        if (off) throw refusal("client_unavailable", "NOT_FOUND");
        return { actions: [CARD] };
      },
    });
    await region();
    off = true;
    s.connection("connecting");
    s.connection("connected");
    await waitFor(() => expect(screen.queryByText(CARD.title)).toBeNull());
  });

  it("ask for the open ones by themselves when the list is cut", async () => {
    const other = card({ id: "00000000-0000-4000-8000-0000000000b2", title: "Older question" });
    const s = await open({
      list: (p) => ((p as Card).status === "pending" ? { actions: [other] } : { actions: [DONE], truncated: true }),
    });
    expect(await screen.findByRole("region", { name: "Older question" })).toBeTruthy();
    expect(screen.getByText("Answer: Friendly")).toBeTruthy();
    expect(s.list.mock.calls.map(([p]) => p)).toEqual([{ sessionKey: KEY }, { sessionKey: KEY, status: "pending" }]);
  });
});

describe("the other kinds", () => {
  it("shows a whole command and confirms or cancels it", async () => {
    const payload = { command: ["npm", "install", "a b", "x\u202ey"], policy_outcome: "ask" };
    const cancelled = card({ kind: "command_preview", payload, status: "cancelled" });
    const s = await open({
      cards: [card({ kind: "command_preview", payload })],
      respond: () => {
        s.server.cards = [cancelled];
        return { action: cancelled, replayed: false };
      },
    });
    expect((await screen.findByRole("region", { name: "Command" })).textContent).toBe("npm install 'a b' $'x\\u202ey'");
    expect(screen.getByRole("button", { name: "Confirm" })).toBeTruthy();
    press("Cancel");
    await waitFor(() => expect(s.respond.mock.calls[0]?.[0]).toEqual({ actionId: ID, response: { decision: "cancel" } }));
    expect(await screen.findByText("Cancelled")).toBeTruthy();
  });

  it("never offers to confirm a command that is blocked or not shown in full", async () => {
    for (const payload of [
      { command: ["rm", "x"], policy_outcome: "blocked" },
      { command: ["echo", "abc...[truncated]"] },
      { command: [] },
    ]) {
      await open({ cards: [card({ kind: "command_preview", payload })] });
      expect(await screen.findByRole("button", { name: "Cancel" })).toBeTruthy();
      expect(screen.queryByRole("button", { name: "Confirm" })).toBeNull();
      cleanup();
    }
  });

  it("runs a connection test, and says why it did not pass", async () => {
    const test = { kind: "connection_test", payload: { target: { type: "provider", id: "p1", name: "Claude" } } };
    const failed = card({ ...test, result: { ok: false, error_class: "verification_failed", trace_id: "t-9" } });
    const s = await open({
      cards: [card(test)],
      respond: () => {
        s.server.cards = [failed];
        return { action: failed, replayed: false };
      },
    });
    await screen.findByText("Checks the connection to Claude.");
    press("Run test");
    expect((await screen.findByRole("alert", { name: "" })).textContent).toContain("The credential was rejected.");
    expect(s.respond.mock.calls[0]?.[0]).toEqual({ actionId: ID, response: {} });
    expect(screen.getByRole("button", { name: "Test again" })).toBeTruthy();
  });

  it("uploads the asked file and answers with its reference, and refuses other kinds before sending", async () => {
    const payload = { purpose: "logo", accept: [".csv"], max_bytes: 1000 };
    const upload = vi.fn(() => ({ path: "sealed-ref", filename: "a.csv", mimeType: "text/csv" }));
    const s = await open({ cards: [card({ kind: "upload_request", payload })], upload, respond: () => new Promise(() => {}) });
    const input = await screen.findByTestId("setup-files");
    fireEvent.change(input, { target: { files: [new File(["x"], "a.exe")] } });
    expect(await screen.findByText(/not a kind of file/)).toBeTruthy();
    fireEvent.change(input, { target: { files: [new File(["x".repeat(1001)], "a.csv")] } });
    expect(await screen.findByText(/is larger than/)).toBeTruthy();
    expect(upload).not.toHaveBeenCalled();
    fireEvent.change(input, { target: { files: [new File(["x"], "a.csv")] } });
    await waitFor(() => expect(screen.getByRole("button", { name: "Send files" }).getAttribute("aria-disabled")).toBeNull());
    press("Send files");
    await waitFor(() => expect(s.respond.mock.calls[0]?.[0]).toEqual({ actionId: ID, response: { files: ["sealed-ref"] } }));
  });

  it("sends the person to the console for a file while uploads are off, for secrets, and for anything it does not know", async () => {
    for (const over of [
      { kind: "upload_request", payload: { purpose: "logo", max_bytes: 1000 } },
      { kind: "secret_request", payload: { fields: [{ id: "api_key" }] } },
      { kind: "permission_request", payload: {} },
      { payload: { ...CARD.payload, min: 2 } },
      { payload: { options: [{ id: "a", label: "A", danger: true }] } },
      { payload: null },
    ]) {
      const { container } = await open({ cards: [card(over)] });
      const shown = await region();
      expect(within(shown).getByText("Finish this one in the Dewee console."), JSON.stringify(over)).toBeTruthy();
      expect(shown.querySelector("input, textarea, form, button")).toBeNull();
      expect(within(shown).getByRole("link", { name: "Continue in the Dewee console" })).toBeTruthy();
      expect(container.innerHTML).not.toContain("api_key");
      cleanup();
    }
  });

  it("shows an unknown kind as one the console has", async () => {
    await open({ cards: [card({ kind: "wire_transfer", title: "Send money" })] });
    expect(await screen.findByRole("region", { name: "This setup card can't be shown here" })).toBeTruthy();
    expect(screen.queryByText("Send money")).toBeNull();
  });

  it("speaks Vietnamese", async () => {
    await open({ locale: "vi" });
    await pick();
    press("Gửi câu trả lời");
    expect(await screen.findByText("Trả lời: Friendly")).toBeTruthy();
    expect(Object.keys(setupCardMessages.vi).sort()).toEqual(Object.keys(setupCardMessages.en).sort());
  });
});

describe("reading the list", () => {
  it("keeps only this conversation's cards, and refuses a list it cannot read", () => {
    const raw = {
      actions: [
        CARD,
        card({ id: ID.replace("a1", "a2"), session_key: OTHER_KEY }),
        card({ id: ID.replace("a1", "a3"), session_key: undefined }),
        card({ id: "x" }),
        null,
        3,
      ],
    };
    expect(parseSetupList(raw, KEY).cards.map((c) => c.card.id)).toEqual([ID]);
    for (const bad of [null, [], {}, { actions: {} }]) expect(() => parseSetupList(bad, KEY)).toThrow();
  });

  it("strips control and bidi characters from every word it shows", () => {
    const listed = parseListedCard(
      card({ title: "Pay\u202e me", body: "a\u0007b", payload: { options: [{ id: "a", label: "Yes\u2066!" }] } }),
      KEY,
    );
    expect(JSON.stringify(listed)).not.toMatch(/\\u20|\\u00|[\u202a-\u202e\u2066-\u2069]/);
    expect(listed?.card.supported && listed.card.title).toMatch(/^Pay ?me$/);
  });

  it("hides the turn that carries an answer to the agent", () => {
    const messages = [
      { role: "user", content: `[[dewee:ui-action-result v1]] choice_request ${ID}: {"selected":["friendly"]}` },
      { role: "assistant", content: "Friendly it is" },
      { role: "user", content: "what is [[dewee:ui-action-result v1]]?" },
    ];
    expect(parseHistoryPage({ messages }, { ownSession: true }).messages.map((m) => m.text)).toEqual([
      "Friendly it is",
      "what is [[dewee:ui-action-result v1]]?",
    ]);
  });

  it("trusts a console link only on the console's own origin", () => {
    expect(trustedConsoleUrl(CLOUD, `${CLOUD}/workspaces/w`)).toBe(`${CLOUD}/workspaces/w`);
    for (const bad of [
      "https://evil.example/",
      "https://app.dewee.sh.evil.example/",
      "https://app.dewee.sh@evil.example/",
      "https://u:p@app.dewee.sh/",
      "http://app.dewee.sh/",
      "javascript:alert(1)",
      `${CLOUD}/a b`,
      `${CLOUD}/${"x".repeat(2048)}`,
      null,
      7,
    ])
      expect(trustedConsoleUrl(CLOUD, bad), String(bad)).toBeNull();
    expect(trustedConsoleUrl(null, `${CLOUD}/`)).toBeNull();
  });

  it("checks a file by its extension, type or family", () => {
    const f = (name: string, type: string) => ({ name, type });
    expect(fileAccepted([], f("a", ""))).toBe(true);
    expect(fileAccepted([".PNG"], f("a.png", ""))).toBe(true);
    expect(fileAccepted(["image/*"], f("a", "image/png"))).toBe(true);
    expect(fileAccepted(["image/*", "text/csv"], f("a", "imagex/png"))).toBe(false);
  });
});
