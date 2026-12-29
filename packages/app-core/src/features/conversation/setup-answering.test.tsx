// @vitest-environment jsdom
import {
  type Availability,
  type ConnectionState,
  createCapabilities,
  createFixtureTransport,
  createPreferences,
  Emitter,
  type FixtureHandler,
  type GateReason,
  type Locale,
  mapHistory,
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
import type { SignedInAccount } from "../start/sign-in-flow";
import { ConversationView } from "./conversation-view";
import { discardHandOvers, HAND_OVER_WAIT_MS } from "./hand-overs";
import { parseHistoryPage } from "./parse";
import { parseListedCard, parseSetupList, trustedConsoleUrl } from "./setup-card";
import { fileAccepted } from "./setup-card-form";
import { setupCardMessages } from "./setup-card-messages";
import { discardUnsettled } from "./unsettled";
import { useChatSession } from "./use-chat-session";
import { announceSignOut, discardIfSignedOut } from "./verified-key";

const KEY = "agent:helper:app:direct:usr-1-0001";
const OTHER_KEY = "agent:helper:app:direct:usr-1-0002";
const ID = "00000000-0000-4000-8000-0000000000a1";
const OTHER_ID = "00000000-0000-4000-8000-0000000000a3";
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
const ACCOUNT = {
  id: "acc-1",
  server: CLOUD,
  where: "cloud",
  origin: CLOUD,
  user: { id: "me", name: "Duy" },
  workspace: { id: "ws1", name: "Acme" },
} as unknown as SignedInAccount;

const SIGNED_IN = { status: "signed-in", account: ACCOUNT };

async function open(
  options: {
    cards?: Card[];
    list?: FixtureHandler;
    respond?: FixtureHandler;
    send?: FixtureHandler;
    upload?: FixtureHandler;
    history?: unknown[] | (() => unknown);
    status?: FixtureHandler;
    feature?: Availability;
    /** Why the feature is not live, as a map read from the server says. */
    reason?: GateReason;
    locale?: Locale;
    own?: boolean;
    /** False: who is signed in is not confirmed until `confirm()`. */
    confirmed?: boolean;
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
      return typeof options.history === "function" ? options.history() : { messages: options.history ?? [] };
    },
    "chat.session.status": options.status ?? (() => ({ running: false })),
    "setup.actions.list": list,
    "setup.actions.respond": respond,
    "chat.send": send,
    ...(options.upload ? { "chat.media.upload": options.upload } : {}),
  });
  const states = new Emitter<ConnectionState>();
  let state: ConnectionState = "connected";
  const transport: Transport = { ...base, state: () => state, onState: (l) => states.on(l) };
  let session = options.confirmed === false ? { status: "signed-out" } : SIGNED_IN;
  const sessions = new Emitter<void>();
  const adapter = { getSession: () => session, subscribe: (l: () => void) => sessions.on(l) } as unknown as SignInAdapter;
  const capabilities = createCapabilities({
    chat: "live",
    "run-status": "live",
    "setup-actions": options.feature ?? "live",
    ...(options.upload ? { attachments: "live" as const } : {}),
  });
  const live = capabilities.get;
  const changes = new Emitter<void>();
  let revision = 0;
  let off = false;
  capabilities.get = (id) => (off && id === "setup-actions" ? "gated" : live(id));
  capabilities.subscribe = (l) => changes.on(l);
  capabilities.revision = () => revision;
  if (options.reason) capabilities.reason = (id) => (id === "setup-actions" ? options.reason : undefined);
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
    confirm: (known = true) =>
      act(() => {
        session = known ? SIGNED_IN : { status: "signed-out" };
        sessions.emit();
      }),
    /** The workspace switches its setup cards off. */
    switchOff: () =>
      act(() => {
        off = true;
        revision += 1;
        changes.emit();
      }),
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
/** Writes a message and sends it. */
const say = (text: string) => {
  const box = screen.getByRole("textbox", { name: /Message/ });
  fireEvent.change(box, { target: { value: text } });
  fireEvent.keyDown(box, { key: "Enter" });
};
/** What each turn sent to the agent was: a message's words, or the card it hands over. */
const turns = (s: { send: { mock: { calls: unknown[][] } } }) =>
  s.send.mock.calls.map(([p]) => (p as Card).message || (p as Card).setupActionId);
const MAY_NOT = "The agent may not have this answer yet.";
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
afterEach(async () => {
  cleanup();
  discardUnsettled();
  discardHandOvers();
  // Streamed cards are kept too, until a deliberate sign-out.
  await announceSignOut(ACCOUNT);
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
    let fail: unknown = refusal("continuation_failed", "UNAVAILABLE");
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

describe("telling the agent", () => {
  const continuation = { session_key: KEY, agent_key: "helper", setup_action_id: ID };
  const two = card({ id: ID.replace("a1", "b2"), title: "Which language?" });
  const forKey = (p: unknown, cards: Card[]) => ({ actions: (p as Card).sessionKey === KEY ? cards : [] });
  /** Opens a conversation beside another one, which has no cards. */
  const openBeside = async (options: Parameters<typeof open>[0] = {}) => {
    const held = { cards: [CARD as Card] };
    const s = await open({
      respond: () => {
        held.cards = [DONE];
        return { action: DONE, replayed: false, continuation };
      },
      list: (p) => forKey(p, held.cards),
      ...options,
    });
    return { ...s, server: held };
  };

  it("is finished on return when the person left before the agent was free", async () => {
    const s = await openBeside();
    await pick();
    s.emit({ type: "run.started", runId: "r1" });
    press("Send answer");
    await screen.findByText("Answer: Friendly");
    s.go(OTHER_KEY);
    await flush();
    expect(s.send).not.toHaveBeenCalled();
    s.go(KEY);
    await waitFor(() => expect(turns(s)).toEqual([ID]));
    expect(s.send.mock.calls[0]?.[0]).toEqual({ agentId: "helper", sessionKey: KEY, message: "", stream: true, setupActionId: ID });
    await flush();
    expect(s.send).toHaveBeenCalledTimes(1);
  });

  it("is finished on return when the person left before the answer was taken, and shows that answer as under way", async () => {
    const late = deferred();
    const s = await openBeside({ respond: () => late.promise });
    await pick();
    press("Send answer");
    s.go(OTHER_KEY);
    await flush();
    s.go(KEY);
    expect(await screen.findByText("Sending your answer…")).toBeTruthy();
    await pick();
    press("Send answer");
    await flush();
    expect(s.respond).toHaveBeenCalledTimes(1);
    s.server.cards = [DONE];
    await act(async () => late.resolve({ action: DONE, replayed: false, continuation }));
    expect(await screen.findByText("Answer: Friendly")).toBeTruthy();
    await waitFor(() => expect(turns(s)).toEqual([ID]));
  });

  it("keeps a late reply away from what is read again on return", async () => {
    const late = deferred();
    const again = deferred();
    let reads = 0;
    const s = await open({
      respond: () => late.promise,
      list: (p) => ((p as Card).sessionKey === KEY && ++reads > 1 ? again.promise : forKey(p, [CARD])),
    });
    await pick();
    press("Send answer");
    s.go(OTHER_KEY);
    await flush();
    s.go(KEY);
    await flush();
    await act(async () => late.resolve({ nothing: "readable" }));
    await flush();
    await act(async () => again.resolve({ actions: [CARD] }));
    expect(await screen.findByRole("button", { name: "Send answer" })).toBeTruthy();
    expect(screen.queryByText(/Checking whether/)).toBeNull();
  });

  it("is offered on return when the hand-over failed while another conversation was open", async () => {
    const sent = deferred();
    const s = await openBeside({ send: () => sent.promise });
    await pick();
    press("Send answer");
    await waitFor(() => expect(s.send).toHaveBeenCalledTimes(1));
    s.go(OTHER_KEY);
    await act(async () => sent.reject(new RpcError({ code: "UNAVAILABLE", message: "x" })));
    expect(screen.queryByText(MAY_NOT)).toBeNull();
    s.go(KEY);
    expect(await screen.findByText(MAY_NOT)).toBeTruthy();
    expect(s.send).toHaveBeenCalledTimes(1);
  });

  it("is not finished under another account, nor after that account signed out on purpose", async () => {
    const s = await open();
    await pick();
    s.emit({ type: "run.started", runId: "r1" });
    press("Send answer");
    await screen.findByText("The agent gets your answer once it is free.");
    await act(() => announceSignOut(ACCOUNT));
    s.emit({ type: "run.completed", runId: "r1", payload: { content: "ok" } });
    await flush();
    expect(s.send).not.toHaveBeenCalled();
  });

  it("keeps nothing of an answer whose reply comes after its account signed out on purpose", async () => {
    const late = deferred();
    const s = await open({ respond: () => late.promise });
    await pick();
    press("Send answer");
    await act(() => announceSignOut(ACCOUNT));
    await act(async () => late.resolve({ action: DONE, replayed: false, continuation }));
    await flush();
    expect(s.send).not.toHaveBeenCalled();
  });

  it("waits for a sign-out being confirmed, and is not sent once that sign-out is", async () => {
    for (const [stored, sent] of [
      [[], 0],
      [[ACCOUNT], 1],
    ] as const) {
      const accounts = deferred<readonly SignedInAccount[]>();
      const other = { ...ACCOUNT, id: "acc-2" };
      const switched = {
        getSession: () => ({ status: "signed-in", account: other }),
        listAccounts: () => accounts.promise,
      } as unknown as SignInAdapter;
      const s = await open();
      await pick();
      const confirming = discardIfSignedOut(switched, ACCOUNT);
      press("Send answer");
      expect(await screen.findByText("Answer: Friendly")).toBeTruthy();
      await flush();
      expect(s.send).not.toHaveBeenCalled();
      await act(async () => {
        accounts.resolve(stored);
        await confirming;
      });
      await flush();
      expect(s.send).toHaveBeenCalledTimes(sent);
      cleanup();
      discardHandOvers();
    }
  });

  it("starts clean after a deliberate sign-out: nothing pressed before it is sent, a new answer is", async () => {
    const late = deferred();
    let asks = 0;
    const s = await open({
      respond: () => {
        if (++asks === 1) return late.promise;
        s.server.cards = [DONE];
        return { action: DONE, replayed: false, continuation };
      },
    });
    await pick();
    press("Send answer");
    await act(() => announceSignOut(ACCOUNT));
    await act(async () => late.reject(new RpcError({ code: "INVALID_REQUEST", message: "x" })));
    await flush();
    expect(screen.queryByText(/couldn't take this answer|Sending your answer/)).toBeNull();
    await pick();
    // Pressed in the same moment as another sign-out.
    const button = screen.getByRole("button", { name: "Send answer" });
    await act(async () => {
      void announceSignOut(ACCOUNT);
      button.click();
    });
    await flush();
    expect(s.respond).toHaveBeenCalledTimes(1);
    await pick();
    press("Send answer");
    await waitFor(() => expect(turns(s)).toEqual([ID]));
    expect(s.respond).toHaveBeenCalledTimes(2);
  });

  it("is not told by a press in the same moment as a deliberate sign-out", async () => {
    const s = await open({ cards: [{ ...DONE, continuation_owed: true }] });
    const button = await screen.findByRole("button", { name: "Tell the agent" });
    await act(async () => {
      void announceSignOut(ACCOUNT);
      button.click();
    });
    await flush();
    expect(s.send).not.toHaveBeenCalled();
  });

  it("goes with a sign-out seen while who is signed in waits to be confirmed again", async () => {
    for (const again of ["later", "at once"]) {
      const s = await open();
      s.confirm(false);
      await pick();
      s.emit({ type: "run.started", runId: "r1" });
      press("Send answer");
      await screen.findByText("The agent gets your answer once it is free.");
      if (again === "later") {
        await act(() => announceSignOut(ACCOUNT));
        await flush();
        s.confirm();
      } else
        await act(async () => {
          void announceSignOut(ACCOUNT);
          s.confirm();
        });
      await flush();
      expect(s.send, again).not.toHaveBeenCalled();
      cleanup();
      discardHandOvers();
    }
  });

  it("is not sent when the sign-out comes just before it, while unconfirmed", async () => {
    const accounts = deferred<readonly SignedInAccount[]>();
    const switched = {
      getSession: () => ({ status: "signed-in", account: { ...ACCOUNT, id: "acc-2" } }),
      listAccounts: () => accounts.promise,
    } as unknown as SignInAdapter;
    const s = await open();
    s.confirm(false);
    await pick();
    const confirming = discardIfSignedOut(switched, ACCOUNT);
    press("Send answer");
    await screen.findByText("Answer: Friendly");
    await flush();
    await act(async () => {
      accounts.resolve([]);
      await confirming;
    });
    await flush();
    expect(s.send).not.toHaveBeenCalled();
  });

  it("goes back to waiting when the person leaves just before it is sent", async () => {
    const accounts = deferred<readonly SignedInAccount[]>();
    const switched = {
      getSession: () => ({ status: "signed-in", account: { ...ACCOUNT, id: "acc-2" } }),
      listAccounts: () => accounts.promise,
    } as unknown as SignInAdapter;
    const s = await openBeside();
    await pick();
    void discardIfSignedOut(switched, ACCOUNT);
    press("Send answer");
    await screen.findByText("Answer: Friendly");
    await flush();
    s.go(OTHER_KEY);
    await act(async () => accounts.resolve([ACCOUNT]));
    await flush();
    expect(s.send).not.toHaveBeenCalled();
    s.go(KEY);
    await waitFor(() => expect(turns(s)).toEqual([ID]));
  });

  it("is not sent when the page closes just before it is", async () => {
    const s = await open();
    await pick();
    s.emit({ type: "run.started", runId: "r1" });
    press("Send answer");
    await screen.findByText("The agent gets your answer once it is free.");
    s.emit({ type: "run.completed", runId: "r1", payload: { content: "ok" } });
    s.unmount();
    await flush();
    expect(s.send).not.toHaveBeenCalled();
  });

  it("goes on when who is signed in is confirmed meanwhile, and is not kept without that", async () => {
    for (const confirmed of [true, false]) {
      const s = await openBeside({ confirmed: false });
      await pick();
      s.emit({ type: "run.started", runId: "r1" });
      press("Send answer");
      await screen.findByText("The agent gets your answer once it is free.");
      if (confirmed) s.confirm();
      s.go(OTHER_KEY);
      await flush();
      s.go(KEY);
      expect(await screen.findByText("Answer: Friendly")).toBeTruthy();
      await flush();
      expect(s.send).toHaveBeenCalledTimes(confirmed ? 1 : 0);
      cleanup();
      discardHandOvers();
    }
  });

  it("is offered after a reload for a card of any kind the server says is still owed", async () => {
    const kinds = [
      DONE,
      card({ kind: "command_preview", payload: { command: ["ls"] }, status: "resolved" }),
      card({ kind: "secret_request", payload: {}, status: "resolved" }),
    ];
    for (const owed of kinds) {
      const s = await open({ cards: [{ ...owed, continuation_owed: true }] });
      expect(await screen.findByText(MAY_NOT)).toBeTruthy();
      expect(s.send).not.toHaveBeenCalled();
      press("Tell the agent");
      await waitFor(() => expect(turns(s)).toEqual([ID]));
      s.emit({ type: "run.started", runId: "r1" });
      s.server.cards = [owed];
      s.emit({ type: "run.completed", runId: "r1", payload: { content: "ok" } });
      await flush();
      expect(screen.queryByText(/Giving your answer/)).toBeNull();
      expect(screen.queryByText(MAY_NOT)).toBeNull();
      cleanup();
      discardHandOvers();
    }
  });

  it("is offered again on return when the list still says owed, and not spoken of during a run", async () => {
    const owed = { ...DONE, continuation_owed: true };
    const s = await openBeside({
      list: (p) => forKey(p, [owed]),
      send: () => {
        throw refusal("continuation_sent", "FAILED_PRECONDITION");
      },
    });
    await screen.findByText(MAY_NOT);
    s.emit({ type: "run.started", runId: "r1" });
    expect(screen.queryByText(MAY_NOT)).toBeNull();
    s.emit({ type: "run.completed", runId: "r1", payload: { content: "ok" } });
    await screen.findByText(MAY_NOT);
    press("Tell the agent");
    await waitFor(() => expect(s.send).toHaveBeenCalledTimes(1));
    await flush();
    expect(screen.queryByText(MAY_NOT)).toBeNull();
    s.go(OTHER_KEY);
    await flush();
    s.go(KEY);
    expect(await screen.findByText(MAY_NOT)).toBeTruthy();
  });

  it("is not offered for an answer that turned out not to be taken, once the card is answered elsewhere", async () => {
    const late = deferred();
    const s = await openBeside({ respond: () => late.promise });
    await pick();
    press("Send answer");
    s.go(OTHER_KEY);
    await flush();
    await act(async () => late.reject(refusal("decision_outcome_unknown", "UNAVAILABLE")));
    s.go(KEY);
    await screen.findByRole("button", { name: "Send answer" });
    await flush();
    s.server.cards = [DONE];
    s.emit({ type: "run.started", runId: "r1" });
    s.emit({ type: "run.completed", runId: "r1", payload: { content: "ok" } });
    await screen.findByText("Answer: Friendly");
    expect(screen.queryByText(MAY_NOT)).toBeNull();
  });

  it("is offered again when the list, read after the run, still says owed", async () => {
    const s = await open({ cards: [{ ...DONE, continuation_owed: true }] });
    await screen.findByText(MAY_NOT);
    press("Tell the agent");
    await waitFor(() => expect(s.send).toHaveBeenCalledTimes(1));
    await flush();
    s.emit({ type: "run.started", runId: "r1" });
    expect(screen.queryByText(MAY_NOT)).toBeNull();
    s.emit({ type: "run.failed", runId: "r1", payload: { message: "x" } });
    expect(await screen.findByText(MAY_NOT)).toBeTruthy();
    expect(s.send).toHaveBeenCalledTimes(1);
  });

  it("goes before the messages that waited for the connection, one turn at a time", async () => {
    const first = deferred();
    const s = await open({ send: (p) => ((p as Card).setupActionId ? first.promise : {}) });
    await pick();
    s.emit({ type: "run.started", runId: "r1" });
    press("Send answer");
    await screen.findByText("The agent gets your answer once it is free.");
    s.connection("connecting");
    s.emit({ type: "run.completed", runId: "r1", payload: { content: "ok" } });
    say("hello");
    s.connection("connected");
    await waitFor(() => expect(s.send).toHaveBeenCalledTimes(1));
    await flush();
    expect(turns(s)).toEqual([ID]);
    await act(async () => first.resolve({}));
    await waitFor(() => expect(turns(s)).toEqual([ID, "hello"]));
  });

  it("waits for the status read asked on reconnecting", async () => {
    const status = deferred();
    let asks = 0;
    const s = await open({ status: () => (++asks > 1 ? status.promise : { running: false }) });
    await pick();
    s.emit({ type: "run.started", runId: "r1" });
    press("Send answer");
    await screen.findByText("The agent gets your answer once it is free.");
    s.connection("connecting");
    s.emit({ type: "run.completed", runId: "r1", payload: { content: "ok" } });
    s.connection("connected");
    await flush();
    expect(s.send).not.toHaveBeenCalled();
    await act(async () => status.resolve({ running: false }));
    await waitFor(() => expect(turns(s)).toEqual([ID]));
  });

  it("waits while a message is being sent", async () => {
    const message = deferred();
    const s = await open({ send: (p) => ((p as Card).message ? message.promise : {}) });
    await pick();
    say("hello");
    await waitFor(() => expect(turns(s)).toEqual(["hello"]));
    press("Send answer");
    await screen.findByText("Answer: Friendly");
    await flush();
    expect(turns(s)).toEqual(["hello"]);
    await act(async () => message.resolve({}));
    await waitFor(() => expect(turns(s)).toEqual(["hello", ID]));
  });

  it("makes a message written meanwhile wait, and says why", async () => {
    const first = deferred();
    const s = await open({ send: (p) => ((p as Card).setupActionId ? first.promise : {}) });
    await pick();
    press("Send answer");
    await waitFor(() => expect(turns(s)).toEqual([ID]));
    say("hello");
    expect(await screen.findByText("Waiting on this device · sends once the agent is free")).toBeTruthy();
    await flush();
    expect(turns(s)).toEqual([ID]);
    await act(async () => first.resolve({}));
    await waitFor(() => expect(turns(s)).toEqual([ID, "hello"]));
  });

  it("makes a message sent again meanwhile wait too", async () => {
    const first = deferred();
    let refused = false;
    const s = await open({
      send: (p) => {
        if ((p as Card).setupActionId) return first.promise;
        if (refused) return {};
        refused = true;
        throw new RpcError({ code: "RATE_LIMITED", message: "", retryable: true });
      },
    });
    await pick();
    say("hello");
    const again = await screen.findByRole("button", { name: "Retry" });
    press("Send answer");
    await waitFor(() => expect(turns(s)).toEqual(["hello", ID]));
    fireEvent.click(again);
    await flush();
    expect(turns(s)).toEqual(["hello", ID]);
    await act(async () => first.resolve({}));
    await waitFor(() => expect(turns(s)).toEqual(["hello", ID, "hello"]));
  });

  it("hands two answers over one after the other", async () => {
    const sent = [deferred(), deferred()];
    let n = 0;
    const owed = { continuation_owed: true, status: "resolved" };
    const s = await open({ cards: [card(owed), { ...two, ...owed }], send: () => sent[n++]?.promise });
    await waitFor(() => expect(screen.getAllByRole("button", { name: "Tell the agent" })).toHaveLength(2));
    for (const b of screen.getAllByRole("button", { name: "Tell the agent" })) fireEvent.click(b);
    await flush();
    expect(s.send).toHaveBeenCalledTimes(1);
    await act(async () => sent[0]?.resolve({}));
    await waitFor(() => expect(turns(s)).toEqual([ID, two.id]));
  });

  it("keeps focus on the card once its button is pressed", async () => {
    await open({ cards: [{ ...DONE, continuation_owed: true }] });
    const button = await screen.findByRole("button", { name: "Tell the agent" });
    button.focus();
    fireEvent.click(button);
    await flush();
    expect(screen.queryByRole("button", { name: "Tell the agent" })).toBeNull();
    expect(document.activeElement).toBe(await region());
  });

  it("is over only when the server says the agent has the answer", async () => {
    for (const [code, over, reason] of [
      ["continuation_sent", true],
      ["conflict", false],
      ["action_closed", false],
      ["not_found", false],
      // The reason a general conflict gives beside its code; a made-up one never passes a host.
      ["conflict", true, "continuation_sent"],
      ["conflict", true, "action_closed"],
    ] as const) {
      const s = await open({
        send: () => {
          throw refusal(code, "FAILED_PRECONDITION", { reason });
        },
      });
      await pick();
      press("Send answer");
      await waitFor(() => expect(s.send).toHaveBeenCalledTimes(1));
      await flush();
      expect(!screen.queryByText(MAY_NOT), code).toBe(over);
      cleanup();
      discardHandOvers();
    }
  });

  it("waits out a run another window started with the same answer, and says nothing false", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let running = false;
    const s = await open({
      status: () => ({ running, ...(running ? { run_id: "r7" } : {}) }),
      send: () => {
        if (!running) throw refusal("continuation_sent", "FAILED_PRECONDITION");
        throw refusal("run_in_progress", "SESSION_CONFLICT");
      },
    });
    await pick();
    running = true;
    press("Send answer");
    expect(await screen.findByText(/The agent is working/)).toBeTruthy();
    expect(screen.queryByText(MAY_NOT)).toBeNull();
    await act(() => vi.advanceTimersByTimeAsync(20_000));
    expect(s.send).toHaveBeenCalledTimes(1);
    running = false;
    await act(() => vi.advanceTimersByTimeAsync(40_000));
    expect(s.send).toHaveBeenCalledTimes(2);
    expect(screen.queryByText(/The agent is working/)).toBeNull();
    expect(screen.queryByText(MAY_NOT)).toBeNull();
  });

  it.each([
    ["continuation_in_progress", undefined],
    ["conflict", "continuation_in_progress"],
  ])("stops trying by itself after a few refusals as %s and offers it", async (code, reason) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const s = await open({
      send: () => {
        throw refusal(code, "FAILED_PRECONDITION", { reason });
      },
    });
    await pick();
    press("Send answer");
    await screen.findByText(/The agent is working/);
    await act(() => vi.advanceTimersByTimeAsync(300_000));
    expect(await screen.findByText(MAY_NOT)).toBeTruthy();
    expect(s.send).toHaveBeenCalledTimes(5);
  });
});

describe("the run that takes an answer", () => {
  const GIVING = "Giving your answer to the agent…";
  const HAS_IT = /its reply didn't finish/;
  const started = { type: "run.started", runId: "r1" };
  const end = (type: string, payload: object = {}) => ({ type, runId: "r1", payload });
  const cut = end("run.failed", { message: "x", interrupted: true });
  /** A server that accepts each hand-over and starts `r1` with it, as the hosts report it. */
  const accept: FixtureHandler = (p, out) => {
    if (!(p as Card).setupActionId) return {};
    out("agent", { sessionKey: KEY, agentId: "helper", ...started });
    return { runId: "r1", sessionKey: KEY };
  };
  const handedOver = async (options: Parameters<typeof open>[0] = {}) => {
    const s = await open({ send: accept, ...options });
    await pick();
    press("Send answer");
    await waitFor(() => expect(s.send).toHaveBeenCalledTimes(1));
    await flush();
    return s;
  };
  const lastRun = (outcome: string, run_id = "r1") => ({ running: false, last_run: { run_id, outcome } });

  it.each([
    ["fails", end("run.failed", { message: "x", code: "internal" }), MAY_NOT],
    ["is stopped", end("run.cancelled"), MAY_NOT],
    ["fails once the agent has it", end("run.failed", { message: "x", code: "setup_result_delivered" }), HAS_IT],
    ["ends well", end("run.completed", { content: "ok" }), null],
  ])("decides whether the agent has it: it %s", async (_how, event, says) => {
    const s = await handedOver();
    // While it runs nothing is claimed either way.
    for (const words of [MAY_NOT, HAS_IT, GIVING]) expect(screen.queryByText(words)).toBeNull();
    s.emit(event);
    await flush();
    if (says) expect(screen.getByText(says)).toBeTruthy();
    else for (const words of [MAY_NOT, HAS_IT, GIVING]) expect(screen.queryByText(words)).toBeNull();
    expect(!!screen.queryByRole("button", { name: "Tell the agent" })).toBe(says === MAY_NOT);
    expect(s.send).toHaveBeenCalledTimes(1);
  });

  it("decides it also when it ends before the request is answered", async () => {
    const answer = deferred();
    const s = await handedOver({ send: () => answer.promise });
    s.emit(started);
    s.emit(end("run.failed", { message: "x" }));
    await act(async () => answer.resolve({ runId: "r1" }));
    expect(await screen.findByText(MAY_NOT)).toBeTruthy();
  });

  it("is offered again when the list read after its run still says owed", async () => {
    const s = await handedOver();
    s.server.cards = [{ ...DONE, continuation_owed: true }];
    s.emit(end("run.completed", { content: "ok" }));
    expect(await screen.findByText(MAY_NOT)).toBeTruthy();
  });

  it("is followed while another conversation is open", async () => {
    for (const [event, offered] of [
      [end("run.cancelled"), true],
      [end("run.completed", { content: "ok" }), false],
    ] as const) {
      const s = await handedOver({ list: (p) => ({ actions: (p as Card).sessionKey === KEY ? [CARD] : [] }) });
      s.go(OTHER_KEY);
      await flush();
      s.server.cards = [DONE];
      s.list.mockImplementation((p) => ({ actions: (p as Card).sessionKey === KEY ? [DONE] : [] }));
      s.emit(event);
      s.go(KEY);
      await screen.findByText("Answer: Friendly");
      await flush();
      expect(!!screen.queryByText(MAY_NOT)).toBe(offered);
      cleanup();
      discardHandOvers();
    }
  });

  it("is not decided by another run's end", async () => {
    const s = await handedOver();
    s.emit({ type: "run.completed", runId: "r0", payload: { content: "old" } });
    s.emit(end("run.cancelled"));
    expect(await screen.findByText(MAY_NOT)).toBeTruthy();
  });

  it.each([
    ["completed", () => lastRun("completed"), false],
    ["failed", () => lastRun("failed"), true],
    ["was stopped", () => lastRun("cancelled"), true],
    ["is not told", () => ({ running: false }), true],
    ["is another run's to tell", () => lastRun("completed", "r5"), true],
    [
      "is refused",
      () => {
        throw refusal("forbidden", "PERMISSION_DENIED");
      },
      true,
    ],
  ])("asks the server once its stream is cut: the run %s", async (_how, answer, offered) => {
    let status: () => unknown = () => ({ running: false });
    const s = await handedOver({ status: () => status() });
    status = answer;
    s.emit(cut);
    await flush();
    expect(!!screen.queryByText(MAY_NOT)).toBe(offered);
    expect(screen.queryByText(GIVING)).toBeNull();
    expect(s.send).toHaveBeenCalledTimes(1);
  });

  it("waits for the end of a cut run the server still has, also when it was dismissed or left", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let status: () => unknown = () => ({ running: false });
    const s = await handedOver({ status: () => status() });
    status = () => {
      throw new RpcError({ code: "UNAVAILABLE", message: "" });
    };
    s.emit(cut);
    expect(await screen.findByText(GIVING)).toBeTruthy();
    press("Dismiss");
    expect(screen.queryByText(MAY_NOT)).toBeNull();
    s.go(OTHER_KEY);
    await flush();
    // Only the opening asks, and its answer brings the run back on screen.
    const reads: ReturnType<typeof deferred>[] = [];
    status = () => {
      const read = deferred();
      reads.push(read);
      return read.promise;
    };
    s.server.cards = [DONE];
    s.go(KEY);
    await screen.findByText("Answer: Friendly");
    await waitFor(() => expect(reads).toHaveLength(1));
    for (const read of reads) {
      await act(async () => read.resolve({ running: true, run_id: "r1" }));
      await flush();
    }
    expect(screen.queryByText(MAY_NOT)).toBeNull();
    status = () => lastRun("failed");
    await act(() => vi.advanceTimersByTimeAsync(40_000));
    expect(await screen.findByText(MAY_NOT)).toBeTruthy();
    expect(s.send).toHaveBeenCalledTimes(1);
  });

  it("is given up on when the server does not answer the request, and lets the messages go", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const answer = deferred();
    const s = await handedOver({ send: (p) => ((p as Card).setupActionId ? answer.promise : {}) });
    say("hello");
    await act(() => vi.advanceTimersByTimeAsync(HAND_OVER_WAIT_MS - 5_000));
    expect(turns(s)).toEqual([ID]);
    expect(screen.getByText(GIVING)).toBeTruthy();
    await act(() => vi.advanceTimersByTimeAsync(10_000));
    expect(turns(s)).toEqual([ID, "hello"]);
    expect(screen.getByText(MAY_NOT)).toBeTruthy();
    // The message's own run says nothing of the answer.
    s.emit({ type: "run.started", runId: "r2" });
    s.emit({ type: "run.completed", runId: "r2", payload: { content: "hi" } });
    await flush();
    expect(screen.getByText(MAY_NOT)).toBeTruthy();
    // Accepted after all: its own run decides, not the one that ended meanwhile.
    await act(async () => answer.resolve({ runId: "r1" }));
    expect(screen.getByText(GIVING)).toBeTruthy();
    s.emit(end("run.cancelled"));
    expect(await screen.findByText(MAY_NOT)).toBeTruthy();
  });
});

describe("the end of an accepted hand-over that no event tells", () => {
  const GIVING = "Giving your answer to the agent…";
  const idle = (run_id?: string, outcome = "completed") => ({ running: false, ...(run_id ? { last_run: { run_id, outcome } } : {}) });
  const start = (out: Parameters<FixtureHandler>[1], runId: string) =>
    out("agent", { sessionKey: KEY, agentId: "helper", type: "run.started", runId });
  const taken = async (status: () => unknown) => {
    const s = await open({
      status: () => status(),
      send: (_p, out) => {
        start(out, "r1");
        return { runId: "r1" };
      },
    });
    await pick();
    press("Send answer");
    await waitFor(() => expect(s.send).toHaveBeenCalledTimes(1));
    await flush();
    return s;
  };

  it.each([
    ["reconnecting", undefined, true],
    ["reconnecting", "r5", true],
    ["reconnecting", "r1", false],
    ["leaving and returning", undefined, true],
    ["leaving and returning", "r5", true],
    ["leaving and returning", "r1", false],
  ])("is the server's to tell after %s (last run: %s)", async (how, last, offered) => {
    let status: () => unknown = () => idle();
    const s = await taken(() => status());
    status = () => idle(last);
    if (how === "reconnecting") {
      s.connection("connecting");
      s.connection("connected");
    } else {
      s.go(OTHER_KEY);
      await flush();
      s.go(KEY);
    }
    await flush();
    await screen.findByText("Answer: Friendly");
    expect(!!screen.queryByText(MAY_NOT)).toBe(offered);
    expect(screen.queryByText(GIVING)).toBeNull();
    expect(s.send).toHaveBeenCalledTimes(1);
  });

  it("is still told by an end that arrives after the server could not tell", async () => {
    const s = await taken(() => idle());
    s.connection("connecting");
    s.connection("connected");
    expect(await screen.findByText(MAY_NOT)).toBeTruthy();
    s.emit({ type: "run.completed", runId: "r5", payload: { content: "other" } });
    await flush();
    expect(screen.getByText(MAY_NOT)).toBeTruthy();
    s.emit({ type: "run.completed", runId: "r1", payload: { content: "ok" } });
    await flush();
    expect(screen.queryByText(MAY_NOT)).toBeNull();
  });

  it("is not told by a status asked for before it was accepted", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const before = deferred();
    let status: () => unknown = () => before.promise;
    const s = await open({ status: () => status(), send: () => ({ runId: "r1" }) });
    await pick();
    press("Send answer");
    await act(() => vi.advanceTimersByTimeAsync(20_000));
    expect(s.send).toHaveBeenCalledTimes(1);
    expect(screen.getByText(GIVING)).toBeTruthy();
    // The read of the opening is still out, and only that one is answered now.
    status = () => new Promise(() => {});
    await act(async () => before.resolve(idle()));
    await flush();
    expect(screen.getByText(GIVING)).toBeTruthy();
    expect(screen.queryByText(MAY_NOT)).toBeNull();
    // The opening is through, so from here on it is asked for by itself.
    status = () => idle();
    await act(() => vi.advanceTimersByTimeAsync(6_000));
    expect(screen.getByText(MAY_NOT)).toBeTruthy();
  });

  it("is asked for while no run is shown", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const s = await open({ send: () => ({ runId: "r1" }) });
    await pick();
    press("Send answer");
    expect(await screen.findByText(GIVING)).toBeTruthy();
    await act(() => vi.advanceTimersByTimeAsync(6_000));
    expect(screen.getByText(MAY_NOT)).toBeTruthy();
    expect(s.send).toHaveBeenCalledTimes(1);
  });

  it("is still its stream's to tell when the server refuses the status", async () => {
    let status: () => unknown = () => idle();
    const s = await taken(() => status());
    status = () => {
      throw refusal("forbidden", "PERMISSION_DENIED");
    };
    s.server.cards = [DONE];
    s.go(OTHER_KEY);
    await flush();
    s.go(KEY);
    await screen.findByText("Answer: Friendly");
    await flush();
    expect(screen.queryByText(MAY_NOT)).toBeNull();
    s.emit({ type: "run.cancelled", runId: "r1", payload: {} });
    expect(await screen.findByText(MAY_NOT)).toBeTruthy();
  });
});

describe("another run ending while an answer is being handed over", () => {
  /** A message's run still streams, unseen since the return because the status is refused, as the answer goes out. */
  const beside = async (answer: () => unknown) => {
    const s = await open({
      status: () => {
        throw refusal("forbidden", "PERMISSION_DENIED");
      },
      send: (p, out) => {
        if ((p as Card).setupActionId) return answer();
        out("agent", { sessionKey: KEY, agentId: "helper", type: "run.started", runId: "r0" });
        return { runId: "r0" };
      },
    });
    await region();
    say("hello");
    await waitFor(() => expect(turns(s)).toEqual(["hello"]));
    s.go(OTHER_KEY);
    await flush();
    s.go(KEY);
    await pick();
    press("Send answer");
    await waitFor(() => expect(turns(s)).toEqual(["hello", ID]));
    s.emit({ type: "run.completed", runId: "r0", payload: { content: "hi" } });
    await flush();
    return s;
  };

  it("does not count for it when the server then refuses it: it goes out again", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const first = deferred();
    let tries = 0;
    const s = await beside(() => (tries++ ? {} : first.promise));
    await act(async () => first.reject(refusal("run_in_progress", "SESSION_CONFLICT")));
    expect(await screen.findByText(/The agent is working/)).toBeTruthy();
    await act(() => vi.advanceTimersByTimeAsync(6_000));
    await waitFor(() => expect(turns(s)).toEqual(["hello", ID, ID]));
  });

  it("does not count for it when the server then accepts it and its own run is stopped", async () => {
    const first = deferred();
    const s = await beside(() => first.promise);
    await act(async () => first.resolve({ runId: "r1" }));
    s.emit({ type: "run.cancelled", runId: "r1", payload: {} });
    expect(await screen.findByText(MAY_NOT)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Tell the agent" })).toBeTruthy();
  });
});

describe("a hand-over refused because its card is closed", () => {
  const closed = refusal("conflict", "FAILED_PRECONDITION", { reason: "action_closed" });
  const OWED = { ...DONE, continuation_owed: true };

  it("follows the list read after it", async () => {
    const s = await open({
      send: () => {
        s.server.cards = [OWED];
        throw closed;
      },
    });
    await pick();
    press("Send answer");
    expect(await screen.findByText(MAY_NOT)).toBeTruthy();
    expect(s.send).toHaveBeenCalledTimes(1);
    s.send.mockImplementation(() => {
      s.server.cards = [DONE];
      throw closed;
    });
    press("Tell the agent");
    await waitFor(() => expect(s.send).toHaveBeenCalledTimes(2));
    await flush();
    expect(screen.queryByText(MAY_NOT)).toBeNull();
  });

  it("does not follow a list read that began before it", async () => {
    const answer = deferred();
    const s = await open({ send: () => answer.promise });
    await pick();
    press("Send answer");
    await waitFor(() => expect(s.send).toHaveBeenCalledTimes(1));
    s.go(OTHER_KEY);
    await flush();
    const before = deferred();
    s.list.mockImplementationOnce(() => before.promise);
    s.go(KEY);
    await flush();
    await act(async () => answer.reject(closed));
    await act(async () => before.resolve({ actions: [OWED] }));
    expect(await screen.findByText("Answer: Friendly")).toBeTruthy();
    await flush();
    expect(screen.queryByText(MAY_NOT)).toBeNull();
  });
});

describe("reading the status for an accepted hand-over", () => {
  const down = () => {
    throw new RpcError({ code: "UNAVAILABLE", message: "" });
  };
  const taken = async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const status = vi.fn((): unknown => ({ running: false }));
    const s = await open({ status, send: () => ({ runId: "r1" }) });
    await pick();
    press("Send answer");
    await screen.findByText("Giving your answer to the agent…");
    status.mockImplementation(down);
    status.mockClear();
    return { s, status };
  };
  const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

  it("is done by one timer, also when the conversation is opened again", async () => {
    const { s, status } = await taken();
    s.go(OTHER_KEY);
    await pass(100);
    status.mockClear();
    s.go(KEY);
    await pass(1_000);
    expect(status).toHaveBeenCalledTimes(1);
    for (const [ms, reads] of [
      [5_000, 2],
      [10_000, 3],
      [20_000, 4],
      [30_000, 5],
    ] as const) {
      await pass(ms);
      expect(status).toHaveBeenCalledTimes(reads);
    }
  });

  it("goes on after the opening had its answer", async () => {
    const { s, status } = await taken();
    s.go(OTHER_KEY);
    await pass(100);
    // The opening finds another window's run, so nothing is settled; that run then ends here.
    status.mockImplementation(() => ({ running: true, run_id: "r7" }));
    s.go(KEY);
    await pass(100);
    status.mockImplementation(() => ({ running: false }));
    s.emit({ type: "run.completed", runId: "r7", payload: { content: "ok" } });
    await pass(6_000);
    expect(screen.getByText(MAY_NOT)).toBeTruthy();
  });

  it("stops once the list no longer holds the card", async () => {
    const { s, status } = await taken();
    await pass(6_000);
    expect(status).toHaveBeenCalledTimes(1);
    s.server.cards = [];
    s.emit({ type: "tool.result", runId: "r8", payload: { id: "t1", name: "ask", ui_action: card({ id: OTHER_ID }) } });
    s.emit({ type: "run.completed", runId: "r8", payload: { content: "ok" } });
    await pass(1_000);
    status.mockClear();
    await pass(120_000);
    expect(status).not.toHaveBeenCalled();
  });
});

describe("asking again after a failure seen once the conversation is opened again", () => {
  const at = (minute: number) => `2026-12-22T08:0${minute}:00Z`;
  const row = (n: number, role: string, content: string) => ({ id: `m${n}`, role, content, created_at: at(n) });
  const stored = (...rows: object[]) => mapHistory({ messages: rows }).messages as unknown[];
  const failed = (runId: string, payload: object = {}) => ({ type: "run.failed", runId, payload: { message: "x", ...payload } });
  const REPLY = [row(1, "user", "set up my shop"), row(2, "assistant", "Pick one.")];
  const TOOL = [row(1, "user", "set up my shop"), row(2, "tool", "[redacted]")];
  const HIDDEN = row(4, "user", "[[dewee:ui-action-result v1]] choice_request c1: {}");
  const refused = () => {
    throw refusal("forbidden", "PERMISSION_DENIED");
  };

  describe.each([
    ["a reply", REPLY],
    ["a tool call", TOOL],
  ])("the earlier turn ending in %s", (_end, rows) => {
    it.each([
      ["goes on", false, () => ({ running: true, run_id: "r1" })],
      ["goes on, its turn stored", true, () => ({ running: true, run_id: "r1" })],
      ["is not told", false, refused],
      ["is not told, its turn stored", true, refused],
    ])("never offers the older question for a hand-over's run that %s", async (_how, hidden, then) => {
      const history = stored(...rows);
      let status: () => unknown = () => ({ running: false });
      const s = await open({
        history,
        status: () => status(),
        send: (_p, out) => {
          out("agent", { sessionKey: KEY, agentId: "helper", type: "run.started", runId: "r1" });
          return { runId: "r1" };
        },
      });
      await pick();
      press("Send answer");
      await waitFor(() => expect(s.send).toHaveBeenCalledTimes(1));
      await flush();
      s.go(OTHER_KEY);
      await flush();
      // Answered by this device's clock at a time the server never told: the list says nothing of it.
      s.server.cards = [{ ...DONE, resolved_at: undefined }];
      if (hidden) history.push(...stored(HIDDEN));
      status = then;
      s.go(KEY);
      await screen.findByText("Answer: Friendly");
      await flush();
      s.emit(failed("r1"));
      expect(await screen.findByText(MAY_NOT)).toBeTruthy();
      expect(screen.getByRole("button", { name: "Dismiss" })).toBeTruthy();
      expect(screen.queryByRole("button", { name: "Ask again" })).toBeNull();
    });
  });

  it("never offers it for a hand-over whose run started only after the return, or whose stream was cut", async () => {
    const answer = deferred();
    let status: () => unknown = () => ({ running: false });
    const s = await open({ history: stored(...TOOL), status: () => status(), send: () => answer.promise });
    await pick();
    press("Send answer");
    await waitFor(() => expect(s.send).toHaveBeenCalledTimes(1));
    s.go(OTHER_KEY);
    await flush();
    s.go(KEY);
    await flush();
    s.emit({ type: "run.started", runId: "r1" });
    await act(async () => answer.resolve({ runId: "r1" }));
    status = () => ({ running: false, last_run: { run_id: "r1", outcome: "failed" } });
    s.emit(failed("r1", { interrupted: true }));
    expect(await screen.findByText(MAY_NOT)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Dismiss" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Ask again" })).toBeNull();
  });

  it.each([
    ["goes on", () => ({ running: true, run_id: "r0" })],
    ["is not told", refused],
  ])("still offers the question of an ordinary run that %s, also when a card was answered meanwhile", async (_how, then) => {
    const history = stored(...REPLY);
    let status: () => unknown = () => ({ running: false });
    const s = await open({
      history,
      cards: [{ ...DONE, resolved_at: at(5) }],
      status: () => status(),
      send: (_p, out) => {
        out("agent", { sessionKey: KEY, agentId: "helper", type: "run.started", runId: "r0" });
        return { runId: "r0" };
      },
    });
    await region();
    await flush();
    say("add a product");
    await waitFor(() => expect(turns(s)).toEqual(["add a product"]));
    await flush();
    s.go(OTHER_KEY);
    await flush();
    history.push(...stored(row(3, "user", "add a product")));
    status = then;
    s.go(KEY);
    await region();
    await flush();
    s.emit(failed("r0"));
    fireEvent.click(await screen.findByRole("button", { name: "Ask again" }));
    await waitFor(() => expect(turns(s)).toEqual(["add a product", "add a product"]));
  });

  it("never offers it when the run was seen on the return before the server named it as the hand-over's", async () => {
    const answer = deferred();
    let status: () => unknown = () => ({ running: false });
    const s = await open({ history: stored(...TOOL), status: () => status(), send: () => answer.promise });
    await pick();
    press("Send answer");
    await waitFor(() => expect(s.send).toHaveBeenCalledTimes(1));
    s.go(OTHER_KEY);
    await flush();
    s.server.cards = [{ ...DONE, resolved_at: undefined }];
    status = () => ({ running: true, run_id: "r1" });
    s.go(KEY);
    await screen.findByText("Answer: Friendly");
    await flush();
    await act(async () => answer.resolve({ runId: "r1" }));
    s.emit(failed("r1"));
    expect(await screen.findByRole("button", { name: "Dismiss" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Ask again" })).toBeNull();
  });

  it.each([
    ["when history could not be read before", undefined, TOOL],
    ["with a question asked elsewhere since", REPLY, [...REPLY, row(4, "user", "from my phone")]],
  ])("never offers it after a reload %s", async (_how, before, after) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const s = await open({
      history: () => {
        if (!before) throw new RpcError({ code: "INVALID_REQUEST", message: "x" });
        return { messages: stored(...before) };
      },
      send: (_p, out) => {
        out("agent", { sessionKey: KEY, agentId: "helper", type: "run.started", runId: "r1" });
        return { runId: "r1" };
      },
    });
    await pick();
    press("Send answer");
    await waitFor(() => expect(s.send).toHaveBeenCalledTimes(1));
    await flush();
    cleanup();
    discardHandOvers();
    let status: unknown = { running: true, run_id: "r1" };
    await open({ history: stored(...after), cards: [{ ...DONE, resolved_at: undefined }], status: () => status });
    await screen.findByText("Answer: Friendly");
    await flush();
    status = { running: false, last_run: { run_id: "r1", outcome: "failed" } };
    await act(() => vi.advanceTimersByTimeAsync(6_000));
    expect(await screen.findByRole("button", { name: "Dismiss" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Ask again" })).toBeNull();
  });

  it("does not take a question asked elsewhere since for the failed one", async () => {
    const history = stored(...REPLY);
    const s = await open({
      history,
      send: (_p, out) => {
        out("agent", { sessionKey: KEY, agentId: "helper", type: "run.started", runId: "r0" });
        return { runId: "r0" };
      },
    });
    await region();
    await flush();
    say("add a product");
    await waitFor(() => expect(turns(s)).toEqual(["add a product"]));
    await flush();
    s.go(OTHER_KEY);
    await flush();
    history.push(...stored(row(3, "user", "add a product"), row(4, "user", "from my phone")));
    s.go(KEY);
    await screen.findByText("from my phone");
    await flush();
    s.emit(failed("r0"));
    expect(await screen.findByRole("button", { name: "Dismiss" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Ask again" })).toBeNull();
  });

  it.each([
    ["another run than its own", "r9", () => ({ runId: "r0" })],
    [
      "a run while it was refused",
      "r9",
      () => {
        throw new RpcError({ code: "INVALID_REQUEST", message: "x" });
      },
    ],
    ["a hand-over's run that has no id", undefined, () => ({ runId: "r0" })],
  ])("does not take the last message sent for the question of %s", async (_how, runId, answer) => {
    const s = await open({ send: (p) => ((p as Card).setupActionId ? {} : answer()) });
    await region();
    say("hello");
    await waitFor(() => expect(turns(s)).toEqual(["hello"]));
    await flush();
    if (!runId) {
      await pick();
      press("Send answer");
      await waitFor(() => expect(turns(s)).toEqual(["hello", ID]));
      await flush();
    }
    s.emit({ ...failed("r9"), runId });
    expect(await screen.findByRole("button", { name: "Dismiss" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Ask again" })).toBeNull();
  });

  it("offers nothing for a run whose question is not known", async () => {
    const s = await open({ history: stored(...REPLY) });
    await region();
    await flush();
    s.emit(failed("r9"));
    expect(await screen.findByRole("button", { name: "Dismiss" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Ask again" })).toBeNull();
  });
});

describe("asking again after a run that failed unseen", () => {
  it.each([
    ["is not offered for a question with a card answered since", "2026-12-22T08:05:00Z", false],
    ["is offered when the card was answered before it", "2026-12-22T07:00:00Z", true],
  ])("%s", async (_how, resolved_at, offered) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let status: unknown = { running: true, run_id: "r1" };
    // The turn that carried the answer was never stored.
    const { messages } = mapHistory({
      messages: [
        { id: "m1", role: "user", content: "Q", created_at: NOW },
        { id: "m2", role: "assistant", content: "Pick one.", created_at: "2026-12-22T08:01:00Z" },
        { id: "m3", role: "tool", content: "[redacted]", created_at: "2026-12-22T08:02:00Z" },
      ],
    });
    await open({ cards: [{ ...DONE, resolved_at }], history: messages, status: () => status });
    await screen.findByText("Answer: Friendly");
    status = { running: false, last_run: { run_id: "r1", outcome: "failed", ended_at: "2026-12-22T08:09:00Z" } };
    await act(() => vi.advanceTimersByTimeAsync(6_000));
    expect(await screen.findByRole("button", { name: "Dismiss" })).toBeTruthy();
    expect(!!screen.queryByRole("button", { name: "Ask again" })).toBe(offered);
  });
});

it("goes on asking about a cut run when another read put it back on screen first", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const second = card({ id: OTHER_ID, title: "Which language?" });
  let status: () => unknown = () => ({ running: false });
  const s = await open({
    cards: [CARD, second],
    status: () => status(),
    respond: (p) => {
      const { actionId } = p as Card;
      const done = { ...DONE, id: actionId };
      s.server.cards = s.server.cards.map((c) => (c.id === actionId ? done : c));
      return { action: done, continuation: { session_key: KEY, agent_key: "helper", setup_action_id: actionId } };
    },
    send: (p, out) => {
      if ((p as Card).setupActionId !== ID) throw refusal("run_in_progress", "SESSION_CONFLICT");
      out("agent", { sessionKey: KEY, agentId: "helper", type: "run.started", runId: "r1" });
      return { runId: "r1" };
    },
  });
  for (const title of [CARD.title, "Which language?"]) {
    const form = within(await screen.findByRole("region", { name: title }));
    fireEvent.click(form.getByRole("radio", { name: "Friendly" }));
    fireEvent.click(form.getByRole("button", { name: "Send answer" }));
    await flush();
  }
  expect(turns(s)).toEqual([ID]);
  const reads: ReturnType<typeof deferred>[] = [];
  status = () => {
    const read = deferred();
    reads.push(read);
    return read.promise;
  };
  // The cut run is asked about, and so is the run the second answer is refused for.
  s.emit({ type: "run.failed", runId: "r1", payload: { message: "x", interrupted: true } });
  await waitFor(() => expect(reads).toHaveLength(2));
  expect(turns(s)).toEqual([ID, OTHER_ID]);
  for (const read of reads) {
    await act(async () => read.resolve({ running: true, run_id: "r1" }));
    await flush();
  }
  status = () => ({ running: false, last_run: { run_id: "r1", outcome: "failed" } });
  await act(() => vi.advanceTimersByTimeAsync(6_000));
  expect(await screen.findByText(MAY_NOT)).toBeTruthy();
});

describe("messages around an answer being handed over", () => {
  it("go out although the setup cards were switched off and the answer refused", async () => {
    const first = deferred();
    const s = await open({ send: (p) => ((p as Card).setupActionId ? first.promise : {}) });
    await pick();
    press("Send answer");
    await waitFor(() => expect(turns(s)).toEqual([ID]));
    say("hello");
    s.switchOff();
    await flush();
    expect(turns(s)).toEqual([ID]);
    await act(async () => first.reject(refusal("not_found", "NOT_FOUND")));
    await waitFor(() => expect(turns(s)).toEqual([ID, "hello"]));
  });

  it("are not held by an answer that waits while the setup cards are off", async () => {
    const s = await open();
    await pick();
    s.emit({ type: "run.started", runId: "r1" });
    press("Send answer");
    await screen.findByText("The agent gets your answer once it is free.");
    s.connection("connecting");
    s.emit({ type: "run.completed", runId: "r1", payload: { content: "ok" } });
    say("hello");
    s.switchOff();
    s.connection("connected");
    await waitFor(() => expect(turns(s)).toEqual(["hello"]));
  });

  it("wait for it one turn at a time when one was sent while the status was being read", async () => {
    let status: () => unknown = () => ({ running: false });
    const message = deferred();
    const s = await open({
      status: () => status(),
      send: (p, out) => {
        const { message: words, setupActionId } = p as Card;
        const runId = `run-${setupActionId ?? words}`;
        const start = () => out("agent", { type: "run.started", sessionKey: KEY, agentId: "helper", runId });
        const accepted = () => {
          start();
          return { runId };
        };
        return words === "A" ? message.promise.then(accepted) : accepted();
      },
    });
    const finish = (runId: string) => s.emit({ type: "run.completed", runId, payload: { content: "ok" } });
    await pick();
    s.emit({ type: "run.started", runId: "r1" });
    press("Send answer");
    await screen.findByText("The agent gets your answer once it is free.");
    s.connection("connecting");
    finish("r1");
    say("B");
    const read = deferred();
    status = () => read.promise;
    s.connection("connected");
    say("A");
    await flush();
    await act(async () => read.resolve({ running: false }));
    await flush();
    expect(turns(s)).toEqual(["A"]);
    await act(async () => message.resolve(undefined));
    await flush();
    expect(turns(s)).toEqual(["A"]);
    finish("run-A");
    await waitFor(() => expect(turns(s)).toEqual(["A", ID]));
    await flush();
    expect(turns(s)).toEqual(["A", ID]);
    finish(`run-${ID}`);
    await waitFor(() => expect(turns(s)).toEqual(["A", ID, "B"]));
  });

  it.each([true, false])("are checked again right before one of unknown outcome goes out (stored meanwhile: %s)", async (stored) => {
    const first = deferred();
    const history: unknown[] = [];
    let lost = false;
    const s = await open({
      history,
      send: (p) => {
        if ((p as Card).setupActionId) return first.promise;
        if (lost) return {};
        lost = true;
        throw new RpcError({ code: "UNAVAILABLE", message: "" });
      },
    });
    await pick();
    say("hello");
    const check = await screen.findByRole("button", { name: "Check and retry" });
    press("Send answer");
    await waitFor(() => expect(turns(s)).toEqual(["hello", ID]));
    fireEvent.click(check);
    expect(await screen.findByText("Waiting on this device · sends once the agent is free")).toBeTruthy();
    if (stored) history.push({ id: "m1", role: "user", content: "hello" });
    await act(async () => first.resolve({}));
    await flush();
    expect(turns(s)).toEqual(stored ? ["hello", ID] : ["hello", ID, "hello"]);
    expect(screen.getAllByText("hello")).toHaveLength(1);
  });
});

describe("a card streamed live while the sign-in lacks the permission", () => {
  const show = async (o: { reason?: GateReason; own?: boolean }, over: Card = {}) => {
    const s = await open({ feature: "gated", ...o });
    await flush();
    s.emit({ type: "run.started", runId: "r1" });
    s.emit({ type: "tool.result", runId: "r1", payload: { id: "t1", name: "ask", ui_action: card(over) } });
    return region();
  };

  it("says to sign in again", async () => {
    const shown = await show({ reason: "scope-required" });
    expect(within(shown).getByText("Sign in again to answer setup cards in this app.")).toBeTruthy();
    expect(within(shown).getByRole("link", { name: "Sign in" })).toBeTruthy();
    expect(within(shown).getByRole("link", { name: "Continue in the Dewee console" })).toBeTruthy();
  });

  it("says nothing of it when signing in would not help", async () => {
    for (const [o, over] of [
      [{ reason: "off" }, {}],
      [{}, {}],
      [{ reason: "scope-required", own: false }, {}],
      [{ reason: "scope-required" }, { kind: "secret_request" }],
      [{ reason: "scope-required" }, { status: "resolved" }],
    ] as const) {
      const shown = await show(o, over);
      expect(within(shown).queryByText(/Sign in again/), JSON.stringify([o, over])).toBeNull();
      expect(within(shown).queryByRole("link", { name: "Sign in" }), JSON.stringify([o, over])).toBeNull();
      cleanup();
    }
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

  it("keeps focus on the card when its fields give way to telling the agent", async () => {
    const s = await open({
      respond: () => {
        s.server.cards = [DONE];
        throw refusal("decision_outcome_unknown", "UNAVAILABLE");
      },
    });
    await pick();
    const send = screen.getByRole("button", { name: "Send answer" });
    send.focus();
    fireEvent.click(send);
    await screen.findByRole("button", { name: "Tell the agent" });
    expect(document.activeElement).toBe(await region());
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

  it("keeps focus on the card when the button is replaced by the check and back, and in a field that stays", async () => {
    let down = false;
    const lost = new RpcError({ code: "UNAVAILABLE", message: "x" });
    await open({
      list: () => {
        if (down) throw lost;
        return { actions: [CARD] };
      },
      respond: () => {
        down = true;
        throw lost;
      },
    });
    const use = async (name: string, then: string, focus = screen.getByRole("button", { name })) => {
      focus.focus();
      press(name);
      await screen.findByRole("button", { name: then });
      expect(screen.queryByRole("button", { name })).toBeNull();
    };
    await pick();
    await use("Send answer", "Check again");
    expect(document.activeElement).toBe(await region());
    down = false;
    await use("Check again", "Send answer");
    expect(document.activeElement).toBe(await region());
    const field = screen.getByRole("radio", { name: "Friendly" });
    await use("Send answer", "Check again", field);
    expect(document.activeElement).toBe(field);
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

  it("keep the hand-over of an answered card that newer cards pushed out of the list", async () => {
    const other = card({ id: "00000000-0000-4000-8000-0000000000b2", title: "Newer question", status: "resolved" });
    const delivered = card({ id: "00000000-0000-4000-8000-0000000000b3", title: "Delivered question", status: "resolved" });
    const s = await open({
      list: (p) => {
        const { status } = p as Card;
        if (status === "resolved") return { actions: [delivered, { ...DONE, continuation_owed: true }] };
        return status === "pending" ? { actions: [] } : { actions: [other], truncated: true };
      },
    });
    expect(await screen.findByRole("button", { name: "Tell the agent" })).toBeTruthy();
    // The answered list is long: only what is still owed is taken from it.
    expect(screen.queryByRole("region", { name: "Delivered question" })).toBeNull();
    expect(s.list.mock.calls.map(([p]) => p)).toEqual([
      { sessionKey: KEY },
      { sessionKey: KEY, status: "pending" },
      { sessionKey: KEY, status: "resolved" },
    ]);
  });

  it("ask for the open ones by themselves when the list is cut", async () => {
    const other = card({ id: "00000000-0000-4000-8000-0000000000b2", title: "Older question" });
    const s = await open({
      list: (p) => {
        const { status } = p as Card;
        if (status === "resolved") return { actions: [DONE] };
        return status === "pending" ? { actions: [other] } : { actions: [DONE], truncated: true };
      },
    });
    expect(await screen.findByRole("region", { name: "Older question" })).toBeTruthy();
    expect(screen.getByText("Answer: Friendly")).toBeTruthy();
    expect(s.list.mock.calls.map(([p]) => p)).toEqual([
      { sessionKey: KEY },
      { sessionKey: KEY, status: "pending" },
      { sessionKey: KEY, status: "resolved" },
    ]);
  });

  it("ask for the open ones by themselves when a full page comes back, whether or not it is marked cut", async () => {
    const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
    const page = Array.from({ length: 50 }, (_, n) => card({ id: id(n), status: "resolved", title: `Done ${n}` }));
    const older = card({ id: id(99), title: "Older question" });
    const s = await open({
      list: (p) => {
        const { status } = p as Card;
        return { actions: status === "pending" ? [older] : status ? [] : page };
      },
    });
    expect(await screen.findByRole("region", { name: "Older question" })).toBeTruthy();
    expect(s.list).toHaveBeenCalledTimes(3);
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

  it("spells out what cannot be seen in a command so that it reads one way only", async () => {
    const shown = async (...command: string[]) => {
      await open({ cards: [card({ kind: "command_preview", payload: { command } })] });
      const words = (await screen.findByRole("region", { name: "Command" })).textContent;
      cleanup();
      return words;
    };
    // A backslash of the argument's own is not taken for one of the escapes.
    expect(await shown("a\\u202eb\u202e'")).toBe("$'a\\\\u202eb\\u202e\\''");
    expect(await shown("a\\b")).toBe("'a\\b'");
    for (const c of ["\u3164", "\u2800", "\u115f", "\uffa0", "\u200b"])
      expect(await shown(`a${c}`)).toBe(`$'a\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}'`);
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
    expect(parseHistoryPage({ messages }, { ownSession: true }).messages).toMatchObject([
      // Its place is kept, not its words.
      { text: "", cardTurn: true },
      { text: "Friendly it is" },
      { text: "what is [[dewee:ui-action-result v1]]?" },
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
