// @vitest-environment jsdom
import {
  type Availability,
  type ConnectionState,
  createCapabilities,
  createFixtureTransport,
  createPreferences,
  Emitter,
  type FixtureHandler,
  memoryStorage,
  RpcError,
  type Transport,
} from "@dewee/core";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { Fragment, type ReactNode, StrictMode, useEffect } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RuntimeProvider } from "../../runtime";
import { useSession } from "../../shell/session";
import { SignInAdapterProvider } from "../start/sign-in-adapter";
import type { SignedInAccount } from "../start/sign-in-flow";
import { createFakeAdapter } from "../start/test-runtime.test-utils";
import { ConversationView } from "./conversation-view";
import { keepCards, keptCards } from "./kept-cards";
import { discardUnsettled, keptUnsettled, recordUnsettled, settleSend, unsettledCount } from "./unsettled";
// The page-unload warning lives with the shared count; the app loads it at start.
import "./unsent";
import { type ChatTarget, useChatSession } from "./use-chat-session";
import { announceSignOut, discardIfSignedOut, verifiedKey } from "./verified-key";

vi.mock("./kept-cards", async (original) => {
  const real = await original<typeof import("./kept-cards")>();
  return { ...real, keepCards: vi.fn(real.keepCards) };
});

const ACC_A: SignedInAccount = {
  id: "acc-a",
  user: { id: "u-1", name: "Duy" },
  workspace: { id: "ws-a", name: "Shop A" },
  server: "cloud",
  where: "sg-1",
};
const ACC_B_WORKSPACE: SignedInAccount = { ...ACC_A, workspace: { id: "ws-b", name: "Shop B" } };
const ACC_OTHER_USER: SignedInAccount = { ...ACC_A, id: "acc-c", user: { id: "u-2", name: "Lan" } };

const ROOM_1: ChatTarget = { agentId: "a1", sessionKey: "s1", agentName: "Agent" };
const ROOM_2: ChatTarget = { agentId: "a1", sessionKey: "s2", agentName: "Agent" };

function setup(
  handlers: Record<string, FixtureHandler>,
  opts: { initial?: ConnectionState; verified?: boolean; adapterSignedIn?: boolean; strict?: boolean; runStatus?: Availability } = {},
) {
  const base = createFixtureTransport({ "chat.history": () => ({ messages: [] }), ...handlers });
  const states = new Emitter<ConnectionState>();
  let state = opts.initial ?? "connected";
  const transport: Transport = { ...base, state: () => state, onState: (l) => states.on(l) };
  const setConnection = (s: ConnectionState) => {
    state = s;
    states.emit(s);
  };
  const fake = createFakeAdapter({}, opts.adapterSignedIn === false ? { status: "signed-out" } : { status: "signed-in", account: ACC_A });
  useSession.getState().setSession(ACC_A.user, ACC_A.workspace);
  // Stands in for the shell's session-scoped remount: a new key remounts everything inside.
  let epoch = 0;
  const Mode = opts.strict ? StrictMode : Fragment;
  const wrapper = ({ children }: { children: ReactNode }) => {
    const inner = (
      <RuntimeProvider
        runtime={{
          platform: "web",
          demo: false,
          transport,
          capabilities: createCapabilities({ chat: "live", ...(opts.runStatus && { "run-status": opts.runStatus }) }),
          preferences: createPreferences(memoryStorage(), "en"),
          openExternal: () => {},
        }}
      >
        <Fragment key={epoch}>{children}</Fragment>
      </RuntimeProvider>
    );
    return <Mode>{opts.verified === false ? inner : <SignInAdapterProvider adapter={fake.adapter}>{inner}</SignInAdapterProvider>}</Mode>;
  };
  let opening: ((chat: ReturnType<typeof useChatSession>) => void) | undefined;
  /** Runs `run` once, when the next conversation opens: it has read what is kept, and that is not committed yet. */
  const whileOpening = (run: NonNullable<typeof opening>) => {
    opening = run;
  };
  const hook = renderHook(
    (t: ChatTarget) => {
      const chat = useChatSession(t);
      // Declared after the hook, so it runs right after the hook's own effects, in the same pass.
      // biome-ignore lint/correctness/useExhaustiveDependencies: the conversation is what opens
      useEffect(() => {
        const run = opening;
        opening = undefined;
        run?.(chat);
      }, [t.sessionKey]);
      return chat;
    },
    { wrapper, initialProps: ROOM_1 },
  );
  /** Switches identity the way the shell does: the adapter's account and the shell session together. */
  const switchTo = (account: SignedInAccount) =>
    act(() => {
      fake.setSession({ status: "signed-in", account });
      useSession.getState().setSession(account.user, account.workspace);
    });
  /** The adapter alone changes, the shell session stays (the adapter finished loading). */
  const verify = (account: SignedInAccount) => act(() => fake.setSession({ status: "signed-in", account }));
  /** The adapter alone reports nobody signed in, the shell session stays. */
  const unverify = () => act(() => fake.setSession({ status: "signed-out" }));
  /** Remounts the conversation the way a session-scoped route does on an identity change. */
  const remount = (target: ChatTarget) => {
    epoch += 1;
    hook.rerender(target);
  };
  return { ...hook, wrapper, setConnection, switchTo, verify, unverify, remount, whileOpening };
}

const lastText = (messages: { text: string; delivery?: string }[]) => messages.at(-1);

afterEach(() => {
  cleanup();
  discardUnsettled();
  vi.restoreAllMocks();
});

describe("unsettled messages for the app session", () => {
  it("survive a conversation switch and come back with their state", async () => {
    const { result, rerender } = setup({}, { initial: "offline" });
    await waitFor(() => expect(result.current.historyStatus).toBe("success"));
    act(() => result.current.send("chưa gửi"));
    expect(lastText(result.current.messages)).toMatchObject({ text: "chưa gửi", delivery: "queued" });

    rerender(ROOM_2);
    await waitFor(() => expect(result.current.messages).toEqual([]));
    expect(unsettledCount()).toBe(1);

    rerender(ROOM_1);
    await waitFor(() => expect(lastText(result.current.messages)).toMatchObject({ text: "chưa gửi", delivery: "queued" }));
  });

  it("apply a send outcome that arrives after switching away", async () => {
    let fail: (e: Error) => void = () => {};
    const send = vi.fn(
      () =>
        new Promise((_resolve, reject) => {
          fail = reject;
        }),
    );
    const { result, rerender } = setup({ "chat.send": send });
    await waitFor(() => expect(result.current.historyStatus).toBe("success"));
    act(() => result.current.send("báo giá"));
    await waitFor(() => expect(lastText(result.current.messages)?.delivery).toBe("sending"));

    rerender(ROOM_2);
    await waitFor(() => expect(result.current.messages).toEqual([]));
    await act(async () => fail(new Error("socket closed")));

    rerender(ROOM_1);
    await waitFor(() => expect(lastText(result.current.messages)).toMatchObject({ text: "báo giá", delivery: "unknown" }));
    // Coming back never resends on its own.
    expect(send).toHaveBeenCalledTimes(1);
  });

  for (const [name, next, account] of [
    ["conversation", ROOM_2, ACC_A],
    ["agent", { ...ROOM_1, agentId: "a2" }, ACC_A],
    ["workspace", ROOM_1, ACC_B_WORKSPACE],
    ["account", ROOM_1, ACC_OTHER_USER],
  ] as const) {
    it(`wait for the original conversation when the ${name} changes on reconnect`, async () => {
      const send = vi.fn(() => ({ runId: "r1" }));
      const { result, rerender, setConnection, switchTo } = setup({ "chat.send": send }, { initial: "offline" });
      await waitFor(() => expect(result.current.historyStatus).toBe("success"));
      act(() => result.current.send("xin chào"));
      act(() => {
        setConnection("connected");
        if (account !== ACC_A) switchTo(account);
        else rerender(next);
      });
      await waitFor(() => expect(result.current.historyStatus).toBe("success"));
      expect(result.current.messages).toEqual([]);
      expect(send).not.toHaveBeenCalled();
      expect(unsettledCount()).toBe(1);

      if (account !== ACC_A) switchTo(ACC_A);
      else rerender(ROOM_1);
      await waitFor(() => expect(lastText(result.current.messages)?.delivery).toBe("sent"));
      expect(send).toHaveBeenCalledTimes(1);
      expect(send.mock.lastCall?.at(0)).toMatchObject({ agentId: ROOM_1.agentId, sessionKey: ROOM_1.sessionKey, message: "xin chào" });
      expect(unsettledCount()).toBe(0);
    });
  }

  it("check a queued retry against its own history even when the new room has the same words", async () => {
    const text = "chào bạn";
    const key = verifiedKey(ACC_A, JSON.stringify([ROOM_1.agentId, ROOM_1.sessionKey]));
    // An uncertain turn whose retry was queued behind a setup answer.
    recordUnsettled(key, [{ id: "m1", author: { kind: "me", name: "Duy" }, text, delivery: "queued", afterUnknown: true }], true);
    const send = vi.fn(() => ({ runId: "r1" }));
    const checked: string[] = [];
    const history: FixtureHandler = (params, _emit, options) => {
      const { sessionKey } = params as ChatTarget;
      if (options?.fresh) checked.push(sessionKey);
      return { messages: sessionKey === ROOM_2.sessionKey ? [{ role: "user", content: text }] : [] };
    };
    const { result, rerender, setConnection } = setup({ "chat.history": history, "chat.send": send }, { initial: "offline" });
    await waitFor(() => expect(lastText(result.current.messages)?.delivery).toBe("queued"));
    act(() => {
      setConnection("connected");
      rerender(ROOM_2);
    });
    await waitFor(() => expect(lastText(result.current.messages)?.text).toBe(text));
    expect(checked).toEqual([]);
    expect(keptUnsettled(key)[0]?.delivery).toBe("queued");
    expect(send).not.toHaveBeenCalled();

    rerender(ROOM_1);
    await waitFor(() => expect(lastText(result.current.messages)?.delivery).toBe("sent"));
    expect(checked).toEqual([ROOM_1.sessionKey]);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.lastCall?.at(0)).toMatchObject({ sessionKey: ROOM_1.sessionKey, message: text });
  });

  it("ignore a send from a previous room and a retry before the new room has its own state", async () => {
    const send = vi.fn(() => ({ runId: "r1" }));
    send.mockImplementationOnce(() => {
      throw new RpcError({ code: "RATE_LIMITED", message: "", retryable: true });
    });
    const { result, rerender, whileOpening } = setup({ "chat.send": send });
    await waitFor(() => expect(result.current.historyStatus).toBe("success"));
    const sendHere = result.current.send;
    act(() => sendHere("chưa gửi"));
    await waitFor(() => expect(lastText(result.current.messages)?.delivery).toBe("failed"));
    const id = result.current.messages.at(-1)!.id;

    whileOpening((chat) => void chat.retry(id));
    rerender(ROOM_2);
    act(() => sendHere("tin nhắn cũ"));
    expect(send).toHaveBeenCalledTimes(1);
    expect(result.current.messages).toEqual([]);

    rerender(ROOM_1);
    await act(() => result.current.retry(id));
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.lastCall?.at(0)).toMatchObject({ sessionKey: ROOM_1.sessionKey, message: "chưa gửi" });
  });

  it("send a kept queued message when its conversation reopens while connected", async () => {
    const send = vi.fn(() => ({ runId: "r1" }));
    const { result, rerender, setConnection } = setup({ "chat.send": send }, { initial: "offline" });
    await waitFor(() => expect(result.current.historyStatus).toBe("success"));
    act(() => result.current.send("xin chào"));
    rerender(ROOM_2);
    await waitFor(() => expect(result.current.messages).toEqual([]));
    act(() => setConnection("connected"));
    // Another conversation's queue never goes out from here.
    expect(send).not.toHaveBeenCalled();

    rerender(ROOM_1);
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(send.mock.calls[0]).toBeDefined();
  });

  it("are never shown in another workspace, and return with their own", async () => {
    const { result, switchTo } = setup({}, { initial: "offline" });
    await waitFor(() => expect(result.current.historyStatus).toBe("success"));
    act(() => result.current.send("của workspace A"));

    switchTo(ACC_B_WORKSPACE);
    await waitFor(() => expect(result.current.messages).toEqual([]));
    act(() => result.current.send("của workspace B"));
    expect(result.current.messages.map((m) => m.text)).toEqual(["của workspace B"]);

    switchTo(ACC_A);
    await waitFor(() => expect(result.current.messages.map((m) => m.text)).toEqual(["của workspace A"]));
    expect(unsettledCount()).toBe(2);
  });

  it("are never shown to another account", async () => {
    const { result, switchTo } = setup({}, { initial: "offline" });
    await waitFor(() => expect(result.current.historyStatus).toBe("success"));
    act(() => result.current.send("riêng tư"));

    switchTo(ACC_OTHER_USER);
    await waitFor(() => expect(result.current.messages).toEqual([]));

    switchTo(ACC_A);
    await waitFor(() => expect(result.current.messages.map((m) => m.text)).toEqual(["riêng tư"]));
  });

  it("are not kept without a verified identity, but still warn while open", async () => {
    const { result, rerender } = setup({}, { initial: "offline", verified: false });
    await waitFor(() => expect(result.current.historyStatus).toBe("success"));
    act(() => result.current.send("không có khoá"));
    await waitFor(() => expect(unsettledCount()).toBe(1));

    rerender(ROOM_2);
    await waitFor(() => expect(unsettledCount()).toBe(0));
    rerender(ROOM_1);
    await waitFor(() => expect(result.current.historyStatus).toBe("success"));
    expect(result.current.messages).toEqual([]);
  });

  it("stay in memory only", async () => {
    const setItem = vi.spyOn(Storage.prototype, "setItem");
    const { result, rerender } = setup({}, { initial: "offline" });
    await waitFor(() => expect(result.current.historyStatus).toBe("success"));
    act(() => result.current.send("bộ nhớ"));
    rerender(ROOM_2);
    rerender(ROOM_1);
    await waitFor(() => expect(lastText(result.current.messages)?.text).toBe("bộ nhớ"));
    expect(setItem).not.toHaveBeenCalled();
  });

  it("warn before the page unloads, only while some exist", async () => {
    const unload = () => {
      const e = new Event("beforeunload", { cancelable: true });
      window.dispatchEvent(e);
      return e.defaultPrevented;
    };
    expect(unload()).toBe(false);
    const { result, unmount } = setup({}, { initial: "offline" });
    await waitFor(() => expect(result.current.historyStatus).toBe("success"));
    act(() => result.current.send("đừng mất"));
    await waitFor(() => expect(unsettledCount()).toBe(1));
    expect(unload()).toBe(true);
    // Still warned after leaving the chat screen: the message is kept, not gone.
    unmount();
    expect(unload()).toBe(true);
    act(() => discardUnsettled());
    expect(unload()).toBe(false);
  });

  it("keep history and what is on screen when the identity becomes verified", async () => {
    const history = { messages: [{ role: "assistant", content: "Chào bạn", agentId: "a1" }] };
    const { result, verify, rerender } = setup({ "chat.history": () => history }, { initial: "offline", adapterSignedIn: false });
    await waitFor(() => expect(result.current.messages.map((m) => m.text)).toEqual(["Chào bạn"]));
    act(() => result.current.send("trước khi xác minh"));
    await waitFor(() => expect(unsettledCount()).toBe(1));

    verify(ACC_A);
    await waitFor(() => expect(result.current.messages.map((m) => m.text)).toEqual(["Chào bạn", "trước khi xác minh"]));
    expect(unsettledCount()).toBe(1);
    // Now kept under the verified key: it survives a switch.
    rerender(ROOM_2);
    await waitFor(() => expect(result.current.messages).toEqual([]));
    rerender(ROOM_1);
    await waitFor(() => expect(lastText(result.current.messages)).toMatchObject({ text: "trước khi xác minh", delivery: "queued" }));
    expect(unsettledCount()).toBe(1);
  });

  it("survive a session-scoped remount for the same identity", async () => {
    const { result, remount } = setup({}, { initial: "offline" });
    await waitFor(() => expect(result.current.historyStatus).toBe("success"));
    act(() => result.current.send("sau khi gắn lại"));
    remount(ROOM_1);
    await waitFor(() => expect(lastText(result.current.messages)).toMatchObject({ text: "sau khi gắn lại", delivery: "queued" }));
    expect(unsettledCount()).toBe(1);
  });

  it("are neither shown nor sent after a remount for a different identity, and return with their own", async () => {
    const send = vi.fn(() => ({ runId: "r1" }));
    const { result, remount, switchTo, setConnection } = setup({ "chat.send": send }, { initial: "offline" });
    await waitFor(() => expect(result.current.historyStatus).toBe("success"));
    act(() => result.current.send("của Duy"));

    switchTo(ACC_OTHER_USER);
    remount(ROOM_1);
    act(() => setConnection("connected"));
    await waitFor(() => expect(result.current.historyStatus).toBe("success"));
    expect(result.current.messages).toEqual([]);
    expect(send).not.toHaveBeenCalled();

    switchTo(ACC_A);
    remount(ROOM_1);
    await waitFor(() => expect(lastText(result.current.messages)?.text).toBe("của Duy"));
    // Back under its own identity and connected, it goes out once.
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
  });

  it("outlive an ended session, and go only when their own account signs out on purpose", async () => {
    const { result } = setup({}, { initial: "offline" });
    await waitFor(() => expect(result.current.historyStatus).toBe("success"));
    act(() => result.current.send("trước khi đăng xuất"));
    await waitFor(() => expect(unsettledCount()).toBe(1));
    act(() => useSession.getState().setSession(null, null));
    expect(unsettledCount()).toBe(1);
    await act(() => announceSignOut(ACC_OTHER_USER));
    expect(unsettledCount()).toBe(1);
    await act(() => announceSignOut(ACC_A));
    expect(unsettledCount()).toBe(0);
  });
});

describe("Check and retry when the user switches away during the check", () => {
  /**
   * `s1` holds one message whose send outcome is unknown. Its history is held until
   * `release`, and then holds that message or not.
   */
  async function checking(switchAway: (h: ReturnType<typeof setup>) => void | Promise<void>, landed: boolean) {
    let calls = 0;
    const send = vi.fn(() => {
      calls += 1;
      if (calls === 1) throw new Error("socket closed");
      return { runId: "r2" };
    });
    let hold = false;
    const held: (() => void)[] = [];
    const release = () => {
      for (const r of held.splice(0)) r();
    };
    const s1History = () => ({ messages: landed ? [{ role: "user", content: "kiểm tra đơn" }] : [] });
    const h = setup({
      "chat.send": send,
      "chat.history": (params) => {
        const { sessionKey } = params as { sessionKey: string };
        if (sessionKey !== "s1") return { messages: [] };
        if (!hold) return { messages: [] };
        return new Promise((resolve) => {
          held.push(() => resolve(s1History()));
        });
      },
    });
    const { result } = h;
    await waitFor(() => expect(result.current.historyStatus).toBe("success"));
    act(() => result.current.send("kiểm tra đơn"));
    await waitFor(() => expect(lastText(result.current.messages)?.delivery).toBe("unknown"));
    const id = result.current.messages.at(-1)?.id ?? "";

    hold = true;
    let checked: Promise<void> = Promise.resolve();
    act(() => {
      checked = result.current.retry(id) ?? Promise.resolve();
    });
    await switchAway(h);
    hold = false;
    await act(async () => {
      release();
      await checked;
    });
    return { ...h, send, id };
  }

  const toRoom2 = ({ rerender }: ReturnType<typeof setup>) => rerender(ROOM_2);
  const toWorkspaceB = ({ switchTo }: ReturnType<typeof setup>) => switchTo(ACC_B_WORKSPACE);
  const toOtherAccount = ({ switchTo }: ReturnType<typeof setup>) => switchTo(ACC_OTHER_USER);
  /** As the shell does it: the identity changes and the session-scoped route remounts. */
  const remountedIn =
    (account: SignedInAccount) =>
    ({ switchTo, remount }: ReturnType<typeof setup>) => {
      switchTo(account);
      remount(ROOM_1);
    };

  for (const [name, switchAway] of [
    ["conversation", toRoom2],
    ["workspace", toWorkspaceB],
    ["account", toOtherAccount],
    ["workspace (remounted)", remountedIn(ACC_B_WORKSPACE)],
    ["account (remounted)", remountedIn(ACC_OTHER_USER)],
  ] as const) {
    it(`checks its own conversation's history after a ${name} switch and retires it there`, async () => {
      const { send } = await checking(switchAway, true);
      expect(send).toHaveBeenCalledTimes(1);
      expect(unsettledCount()).toBe(0);
    });

    it(`never resends after a ${name} switch, and keeps it checkable in its own conversation`, async () => {
      const { send, result, rerender, switchTo } = await checking(switchAway, false);
      expect(send).toHaveBeenCalledTimes(1);
      expect(unsettledCount()).toBe(1);
      switchTo(ACC_A);
      rerender(ROOM_1);
      await waitFor(() =>
        expect(lastText(result.current.messages)).toMatchObject({ text: "kiểm tra đơn", delivery: "unknown", checkFailed: true }),
      );
      expect(send).toHaveBeenCalledTimes(1);
    });
  }

  it("finishes a check that started while the screen was reading history, after a conversation switch", async () => {
    let calls = 0;
    const send = vi.fn(() => {
      calls += 1;
      if (calls === 1) throw new Error("socket closed");
      return { runId: "r2" };
    });
    let hold = false;
    const held: { resolve: () => void; signal?: AbortSignal }[] = [];
    const h = setup({
      "chat.send": send,
      "chat.history": (params, _emit, options) => {
        const { sessionKey } = params as { sessionKey: string };
        if (sessionKey !== "s1" || !hold) return { messages: [] };
        return new Promise((resolve) => {
          held.push({ resolve: () => resolve({ messages: [{ role: "user", content: "kiểm tra đơn" }] }), signal: options?.signal });
        });
      },
    });
    const { result, rerender } = h;
    await waitFor(() => expect(result.current.historyStatus).toBe("success"));
    act(() => result.current.send("kiểm tra đơn"));
    await waitFor(() => expect(lastText(result.current.messages)?.delivery).toBe("unknown"));
    const id = result.current.messages.at(-1)?.id ?? "";

    // The screen's own history read is in flight (a reload, a reconnect) when the person checks.
    hold = true;
    act(() => void result.current.reloadHistory());
    await waitFor(() => expect(held).toHaveLength(1));
    let checked: Promise<void> = Promise.resolve();
    act(() => {
      checked = result.current.retry(id) ?? Promise.resolve();
    });
    // The check reads on its own, with nothing that leaving can cancel.
    await waitFor(() => expect(held).toHaveLength(2));
    expect(held[1]?.signal).toBeUndefined();

    rerender(ROOM_2);
    await waitFor(() => expect(held[0]?.signal?.aborted).toBe(true));
    hold = false;
    await act(async () => {
      for (const h of held.splice(0)) h.resolve();
      await checked;
    });
    // The check found the message in its own conversation and retired it there, unsent.
    expect(send).toHaveBeenCalledTimes(1);
    expect(unsettledCount()).toBe(0);
  });

  it("never sends a message whose account signed out while it was being checked", async () => {
    const { send, result } = await checking(() => act(() => announceSignOut(ACC_A)), false);
    expect(send).toHaveBeenCalledTimes(1);
    expect(unsettledCount()).toBe(0);
    expect(result.current.messages.some((m) => m.text === "kiểm tra đơn")).toBe(false);
  });

  it("checks again right before sending, after a sign-out being confirmed meanwhile has finished", async () => {
    let decided: Promise<boolean> = Promise.resolve(false);
    const { send, result } = await checking(() => {
      // A sign-out decision is under way while the history check runs: the account turns out
      // to be gone only after the history has come back.
      let finish: (accounts: SignedInAccount[]) => void = () => {};
      const elsewhere = createFakeAdapter(
        {
          listAccounts: () =>
            new Promise<SignedInAccount[]>((resolve) => {
              finish = resolve;
            }),
        },
        { status: "signed-in", account: ACC_OTHER_USER },
      );
      decided = discardIfSignedOut(elsewhere.adapter, ACC_A);
      setTimeout(() => finish([ACC_OTHER_USER]), 30);
    }, false);
    expect(await decided).toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
    expect(unsettledCount()).toBe(0);
    expect(result.current.messages.some((m) => m.text === "kiểm tra đơn")).toBe(false);
  });

  it("leave nothing under the old key when a message is sent as the verified key changes", async () => {
    const { result, verify } = setup({}, { initial: "offline" });
    await waitFor(() => expect(result.current.historyStatus).toBe("success"));
    const moved = { ...ACC_A, where: "sg-2" };
    // One commit brings both: the new key and the message.
    act(() => {
      result.current.send("chưa gửi");
      verify(moved);
    });
    const keyOf = (account: SignedInAccount) => verifiedKey(account, JSON.stringify([ROOM_1.agentId, ROOM_1.sessionKey]));
    expect(keptUnsettled(keyOf(moved)).map((m) => m.text)).toEqual(["chưa gửi"]);
    expect(keptUnsettled(keyOf(ACC_A))).toEqual([]);
    expect(unsettledCount()).toBe(1);
  });

  it("brings a message whose check was lost back as checkable, not stuck on Sending", () => {
    const key = JSON.stringify([ACC_A.server, ACC_A.where, ACC_A.id, ACC_A.user.id, ACC_A.workspace?.id ?? null, "c"]);
    recordUnsettled(key, [{ id: "m1", author: { kind: "me", name: "Duy" }, text: "x", delivery: "sending" }], true);
    expect(keptUnsettled(key)[0]?.delivery).toBe("unknown");
  });
});

/** The conversation on screen, as a room shows it. */
function Screen() {
  const model = useChatSession(ROOM_1);
  return (
    <ConversationView model={model} header={null} agentName="Agent" names={[]} draftKey="d" placeholder="" emptyBody="" label="Chat" />
  );
}

describe("setup cards for the app session", () => {
  // Kept cards outlive a test like they outlive a screen: only a sign-out drops them.
  afterEach(() => announceSignOut(ACC_A));

  const CARD_ID = "0b7c1f0e-7f4a-4c55-9d53-0f6f8a1f2b11";
  const ui_action = {
    schema: "dewee.ui-action.v1",
    id: CARD_ID,
    kind: "permission_request",
    status: "pending",
    title: "Allow it",
    expires_at: "2099-01-01T00:00:00Z",
  };
  /** A conversation whose turn showed a card, and whose answer is in history. */
  async function withCard(opts: { adapterSignedIn?: boolean; strict?: boolean } = {}) {
    let stored: unknown[] = [];
    let emitAgent: (payload: unknown) => void = () => {};
    const view = setup(
      {
        "chat.history": (params) => ({ messages: (params as { sessionKey: string }).sessionKey === ROOM_1.sessionKey ? stored : [] }),
        "chat.send": (_params, emit) => {
          emitAgent = (payload) => emit("agent", payload);
          const event = (type: string, payload?: unknown) => emit("agent", { type, sessionKey: ROOM_1.sessionKey, runId: "r1", payload });
          event("run.started");
          event("tool.result", { id: "t1", ui_action });
          stored = [
            { role: "user", content: "set up" },
            { role: "assistant", content: "See the card" },
          ];
          event("run.completed", { content: "See the card" });
          return { runId: "r1" };
        },
      },
      opts,
    );
    await waitFor(() => expect(view.result.current.historyStatus).toBe("success"));
    act(() => view.result.current.send("set up"));
    const rows = () => view.result.current.messages.map((m) => (m.setupCard ? "card" : m.text));
    await waitFor(() => expect(rows()).toEqual(["set up", "card", "See the card"]));
    return { ...view, rows, emitAgent: (payload: unknown) => emitAgent(payload) };
  }

  it("come back in place after another conversation or workspace was open", async () => {
    const { rerender, switchTo, remount, rows } = await withCard();
    rerender(ROOM_2);
    await waitFor(() => expect(rows()).toEqual([]));
    rerender(ROOM_1);
    await waitFor(() => expect(rows()).toEqual(["set up", "card", "See the card"]));

    switchTo(ACC_B_WORKSPACE);
    remount(ROOM_1);
    await waitFor(() => expect(rows()).toEqual(["set up", "See the card"]));
    switchTo(ACC_A);
    remount(ROOM_1);
    await waitFor(() => expect(rows()).toEqual(["set up", "card", "See the card"]));
  });

  const keyOf = (account: SignedInAccount) => verifiedKey(account, JSON.stringify([ROOM_1.agentId, ROOM_1.sessionKey]));

  it("move with the conversation when its verified key changes, leaving none under the old one", async () => {
    const { verify, rows } = await withCard();
    expect(keptCards(keyOf(ACC_A))).toHaveLength(1);
    const moved = { ...ACC_A, where: "sg-2" };
    verify(moved);
    await waitFor(() => expect(keptCards(keyOf(moved))).toHaveLength(1));
    expect(keptCards(keyOf(ACC_A))).toBeUndefined();
    expect(rows()).toEqual(["set up", "card", "See the card"]);
    await act(async () => void (await announceSignOut(moved)));
  });

  it("leave none under the old key when they change as the verified key does", async () => {
    const { verify, emitAgent, rows } = await withCard();
    const moved = { ...ACC_A, where: "sg-2" };
    const event = (type: string, payload?: unknown) => ({ type, sessionKey: ROOM_1.sessionKey, runId: "r2", payload });
    act(() => emitAgent(event("run.started")));
    // One commit brings both: the new key and another card.
    act(() => {
      emitAgent(event("tool.result", { id: "t2", ui_action: { ...ui_action, id: CARD_ID.replace("0b7c1f0e", "1b7c1f0e") } }));
      verify(moved);
    });
    expect(rows().filter((row) => row === "card")).toHaveLength(2);
    expect(keptCards(keyOf(moved))).toHaveLength(2);
    expect(keptCards(keyOf(ACC_A))).toBeUndefined();
    await act(async () => void (await announceSignOut(moved)));
  });

  it("are kept only once the identity is verified, and then join the ones kept before", async () => {
    const first = await withCard();
    const before = keptCards(keyOf(ACC_A)) ?? [];
    first.unmount();
    const earlier = before.map((c) => ({ ...c, row: { ...c.row, id: "card:earlier" } }));
    keepCards(keyOf(ACC_A), earlier);

    vi.mocked(keepCards).mockClear();
    const { verify, rows } = await withCard({ adapterSignedIn: false });
    expect(keepCards).not.toHaveBeenCalled();
    verify(ACC_A);
    await waitFor(() => expect(rows()).toEqual(["set up", "card", "card", "See the card"]));
    expect(keptCards(keyOf(ACC_A))).toHaveLength(2);
  });

  it("do not hide that the conversation could not be read, nor its Try again", async () => {
    const first = await withCard();
    first.unmount();
    let down = true;
    const history = vi.fn(() => {
      if (down) throw new Error("socket closed");
      return { messages: [{ role: "user", content: "set up" }] };
    });
    const { result, wrapper } = setup({ "chat.history": history });
    await waitFor(() => expect(result.current.historyStatus).toBe("error"), { timeout: 5_000 });
    cleanup();
    render(<Screen />, { wrapper });
    const retry = await screen.findByRole("button", { name: "Try again" }, { timeout: 5_000 });
    expect(screen.getByRole("region", { name: "Allow it" })).toBeTruthy();
    down = false;
    fireEvent.click(retry);
    await waitFor(() => expect(screen.queryByRole("button", { name: "Try again" })).toBeNull());
    expect(screen.getByText("set up")).toBeTruthy();
    expect(screen.getByRole("region", { name: "Allow it" })).toBeTruthy();
  });

  it("are never shown to another person, and go when their account signs out", async () => {
    const { switchTo, remount, rows } = await withCard();
    switchTo(ACC_OTHER_USER);
    remount(ROOM_1);
    await waitFor(() => expect(rows()).toEqual(["set up", "See the card"]));
    await act(async () => void (await announceSignOut(ACC_A)));
    switchTo(ACC_A);
    remount(ROOM_1);
    await waitFor(() => expect(rows()).toEqual(["set up", "See the card"]));
  });
});

describe.each([
  ["plain", false],
  ["StrictMode", true],
])("a sign-out on purpose (%s)", (_mode, strict) => {
  afterEach(async () => {
    await announceSignOut(ACC_A);
    await announceSignOut(ACC_OTHER_USER);
  });

  const keyOf = (account: SignedInAccount, room = ROOM_1) => verifiedKey(account, JSON.stringify([room.agentId, room.sessionKey]));
  const texts = (messages: { text: string; setupCard?: unknown }[]) => messages.map((m) => (m.setupCard ? "card" : m.text));
  const cardEvent = (n: number) => ({
    type: "tool.result",
    sessionKey: ROOM_1.sessionKey,
    runId: "r1",
    payload: {
      id: `t${n}`,
      ui_action: {
        schema: "dewee.ui-action.v1",
        id: `${n}b7c1f0e-7f4a-4c55-9d53-0f6f8a1f2b11`,
        kind: "permission_request",
        status: "pending",
        title: "Allow it",
        expires_at: "2099-01-01T00:00:00Z",
      },
    },
  });
  /** An open conversation, offline unless told otherwise, whose agent can stream events. */
  async function open(handlers: Record<string, FixtureHandler> = {}, initial: ConnectionState = "offline", runStatus?: Availability) {
    let emit: (name: string, payload: unknown) => void = () => {};
    const history = vi.fn((): unknown => ({ messages: [{ role: "assistant", content: "Chào bạn", agentId: "a1" }] }));
    const view = setup(
      {
        "chat.history": (_params, send) => {
          emit = send;
          return history();
        },
        ...handlers,
      },
      { initial, strict, runStatus },
    );
    await waitFor(() => expect(texts(view.result.current.messages)).toEqual(["Chào bạn"]));
    /** A turn that shows one card and ends. */
    const showCard = (n: number) => {
      emit("agent", cardEvent(n));
      emit("agent", { type: "run.completed", sessionKey: ROOM_1.sessionKey, runId: "r1" });
    };
    return { ...view, history, showCard };
  }

  it("wins over a conversation that is opening with an older copy of its messages and cards", async () => {
    const { result, rerender, whileOpening, showCard } = await open();
    act(() => {
      result.current.send("chưa gửi");
      showCard(1);
    });
    rerender(ROOM_2);
    expect(keptUnsettled(keyOf(ACC_A))).toHaveLength(1);
    expect(keptCards(keyOf(ACC_A))).toHaveLength(1);

    whileOpening(() => void announceSignOut(ACC_A));
    rerender(ROOM_1);
    expect(keptUnsettled(keyOf(ACC_A))).toEqual([]);
    expect(keptCards(keyOf(ACC_A))).toBeUndefined();
    expect(unsettledCount()).toBe(0);
    await waitFor(() => expect(texts(result.current.messages)).toEqual(["Chào bạn"]));
  });

  it("wins over a conversation that is mounting with an older copy", async () => {
    const { result, remount, whileOpening, showCard } = await open();
    act(() => {
      result.current.send("chưa gửi");
      showCard(1);
    });
    whileOpening(() => void announceSignOut(ACC_A));
    remount(ROOM_1);
    expect(keptUnsettled(keyOf(ACC_A))).toEqual([]);
    expect(keptCards(keyOf(ACC_A))).toBeUndefined();
    await waitFor(() => expect(texts(result.current.messages)).toEqual(["Chào bạn"]));
  });

  for (const order of ["before", "after"] as const) {
    it(`drops a message sent just ${order} it in the same batch, and one sent later is kept`, async () => {
      const send = vi.fn(() => ({ runId: "r1" }));
      const { result, rerender, setConnection } = await open({ "chat.send": send });
      act(() => {
        if (order === "before") result.current.send("cùng lúc");
        void announceSignOut(ACC_A);
        if (order === "after") result.current.send("cùng lúc");
        setConnection("connected");
      });
      expect(keptUnsettled(keyOf(ACC_A))).toEqual([]);
      await waitFor(() => expect(texts(result.current.messages)).toEqual(["Chào bạn"]));
      expect(send).not.toHaveBeenCalled();

      act(() => setConnection("offline"));
      act(() => result.current.send("sau đó"));
      expect(keptUnsettled(keyOf(ACC_A)).map((m) => m.text)).toEqual(["sau đó"]);
      rerender(ROOM_2);
      rerender(ROOM_1);
      await waitFor(() => expect(texts(result.current.messages)).toEqual(["Chào bạn", "sau đó"]));
    });
  }

  it("does not bring a dropped message back when the same person signs in again, and keeps new ones", async () => {
    const { result, rerender, switchTo } = await open();
    act(() => {
      result.current.send("cùng lúc");
      void announceSignOut(ACC_A);
      useSession.getState().setSession(null, null);
    });
    switchTo(ACC_A);
    await waitFor(() => expect(texts(result.current.messages)).toEqual(["Chào bạn"]));
    act(() => result.current.send("phiên mới"));
    rerender(ROOM_2);
    rerender(ROOM_1);
    await waitFor(() => expect(texts(result.current.messages)).toEqual(["Chào bạn", "phiên mới"]));
    expect(keptUnsettled(keyOf(ACC_A)).map((m) => m.text)).toEqual(["phiên mới"]);
  });

  it("lets a conversation left open with nothing to drop keep what is sent next", async () => {
    const { result } = await open();
    await act(() => announceSignOut(ACC_A));
    act(() => result.current.send("sau đó"));
    await waitFor(() => expect(texts(result.current.messages)).toEqual(["Chào bạn", "sau đó"]));
    expect(keptUnsettled(keyOf(ACC_A)).map((m) => m.text)).toEqual(["sau đó"]);
  });

  it("is not undone by the next card of a conversation still open", async () => {
    const { result, showCard } = await open();
    act(() => showCard(1));
    expect(keptCards(keyOf(ACC_A))).toHaveLength(1);
    // The card arrives in the same batch as the sign-out.
    act(() => {
      void announceSignOut(ACC_A);
      showCard(2);
    });
    expect(keptCards(keyOf(ACC_A))).toBeUndefined();
    // A later one is kept alone: the cards from before stay gone.
    act(() => showCard(3));
    expect(keptCards(keyOf(ACC_A))).toHaveLength(1);
    expect(texts(result.current.messages).filter((t) => t === "card")).toHaveLength(1);
  });

  it("leaves other accounts' messages and cards, kept or on screen, as they are", async () => {
    const { result, rerender, switchTo, showCard } = await open();
    act(() => result.current.send("của Duy"));
    switchTo(ACC_OTHER_USER);
    await waitFor(() => expect(texts(result.current.messages)).toEqual(["Chào bạn"]));
    act(() => {
      result.current.send("của Lan");
      showCard(1);
      void announceSignOut(ACC_A);
    });
    expect(keptUnsettled(keyOf(ACC_A))).toEqual([]);
    expect(keptUnsettled(keyOf(ACC_OTHER_USER)).map((m) => m.text)).toEqual(["của Lan"]);
    expect(keptCards(keyOf(ACC_OTHER_USER))).toHaveLength(1);
    expect(texts(result.current.messages).sort()).toEqual(["Chào bạn", "card", "của Lan"].sort());
    rerender(ROOM_2);
    rerender(ROOM_1);
    await waitFor(() => expect(texts(result.current.messages).sort()).toEqual(["Chào bạn", "card", "của Lan"].sort()));
  });

  it("is seen while the conversation waits to be verified again, and what is written after it is kept", async () => {
    const { result, verify, unverify } = await open();
    act(() => result.current.send("trước đó"));
    unverify();
    expect(texts(result.current.messages)).toEqual(["Chào bạn", "trước đó"]);
    await act(() => announceSignOut(ACC_A));
    expect(texts(result.current.messages)).toEqual(["Chào bạn"]);
    expect(unsettledCount()).toBe(0);
    act(() => result.current.send("sau đó"));

    verify(ACC_A);
    await waitFor(() => expect(texts(result.current.messages)).toEqual(["Chào bạn", "sau đó"]));
    expect(keptUnsettled(keyOf(ACC_A)).map((m) => m.text)).toEqual(["sau đó"]);
  });

  it("is seen when the same account is verified again in the same batch", async () => {
    const { result, verify, unverify } = await open();
    act(() => result.current.send("trước đó"));
    unverify();
    act(() => {
      void announceSignOut(ACC_A);
      verify(ACC_A);
    });
    await waitFor(() => expect(texts(result.current.messages)).toEqual(["Chào bạn"]));
    expect(keptUnsettled(keyOf(ACC_A))).toEqual([]);
  });

  it("of another account loses nothing while the conversation waits to be verified again", async () => {
    const { result, verify, unverify } = await open();
    act(() => result.current.send("trước đó"));
    unverify();
    await act(() => announceSignOut(ACC_OTHER_USER));
    verify(ACC_A);
    expect(texts(result.current.messages)).toEqual(["Chào bạn", "trước đó"]);
    expect(keptUnsettled(keyOf(ACC_A)).map((m) => m.text)).toEqual(["trước đó"]);
  });

  it("loses nothing of another conversation opened before the identity was verified again", async () => {
    const { result, rerender, unverify } = await open();
    unverify();
    rerender(ROOM_2);
    await waitFor(() => expect(texts(result.current.messages)).toEqual(["Chào bạn"]));
    act(() => result.current.send("chưa rõ của ai"));
    await act(() => announceSignOut(ACC_A));
    expect(texts(result.current.messages)).toEqual(["Chào bạn", "chưa rõ của ai"]);
  });

  it("asks again whether a run is in flight, since the one on screen went too", async () => {
    const status = vi.fn(() => ({ running: true, run_id: "r1" }));
    const { result } = await open({ "chat.session.status": status }, "connected", "live");
    await waitFor(() => expect(result.current.run).toMatchObject({ runId: "r1", resumed: true }));
    const asked = status.mock.calls.length;
    await act(() => announceSignOut(ACC_A));
    await waitFor(() => expect(status).toHaveBeenCalledTimes(asked + 1));
    await waitFor(() => expect(result.current.run).toMatchObject({ runId: "r1", resumed: true }));
  });

  it("stops a message sent or retried in the same batch, but not one sent after signing in again", async () => {
    const send = vi.fn((): unknown => ({ runId: "r1" }));
    send.mockImplementationOnce(() => {
      throw new RpcError({ code: "RATE_LIMITED", message: "", retryable: true });
    });
    const { result, switchTo } = await open({ "chat.send": send }, "connected");
    act(() => result.current.send("bị từ chối"));
    await waitFor(() => expect(lastText(result.current.messages)?.delivery).toBe("failed"));
    const refused = result.current.messages.at(-1)?.id ?? "";
    expect(send).toHaveBeenCalledTimes(1);
    await act(async () => {
      void announceSignOut(ACC_A);
      result.current.send("cùng lúc");
      void result.current.retry(refused);
      useSession.getState().setSession(null, null);
    });
    expect(send).toHaveBeenCalledTimes(1);

    switchTo(ACC_A);
    act(() => result.current.send("phiên mới"));
    await waitFor(() => expect(send).toHaveBeenCalledTimes(2));
    expect(send.mock.lastCall?.at(0)).toMatchObject({ message: "phiên mới" });
    await waitFor(() => expect(lastText(result.current.messages)).toMatchObject({ text: "phiên mới", delivery: "sent" }));
  });

  it("stops a resend whose check it overtook while the conversation waits to be verified again", async () => {
    const send = vi.fn(() => {
      throw new Error("socket closed");
    });
    const { result, unverify, history } = await open({ "chat.send": send }, "connected");
    act(() => result.current.send("chưa rõ"));
    await waitFor(() => expect(lastText(result.current.messages)?.delivery).toBe("unknown"));
    unverify();
    let answer: (page: unknown) => void = () => {};
    history.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
    const reads = history.mock.calls.length;
    const id = result.current.messages.at(-1)?.id ?? "";
    let done: Promise<unknown> = Promise.resolve();
    act(() => {
      done = result.current.retry(id);
    });
    await waitFor(() => expect(history).toHaveBeenCalledTimes(reads + 1));
    await act(() => announceSignOut(ACC_A));
    await act(async () => {
      answer({ messages: [] });
      await done;
    });
    expect(send).toHaveBeenCalledTimes(1);
    expect(unsettledCount()).toBe(0);
  });

  it("does not stop a message sent while the conversation is starting clean", async () => {
    const send = vi.fn(() => ({ runId: "r1" }));
    const { result, rerender, whileOpening } = await open({ "chat.send": send }, "connected");
    whileOpening((chat) => chat.send("ngay khi mở"));
    act(() => {
      void announceSignOut(ACC_A);
      rerender(ROOM_2);
    });
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(lastText(result.current.messages)).toMatchObject({ text: "ngay khi mở", delivery: "sent" }));
  });

  it("a send that settles while its conversation is opening keeps its outcome", async () => {
    const { result, rerender, whileOpening } = await open({ "chat.send": () => new Promise(() => {}) }, "connected");
    act(() => result.current.send("báo giá"));
    const id = result.current.messages.at(-1)?.id ?? "";
    rerender(ROOM_2);
    whileOpening(() => settleSend(keyOf(ACC_A), id, { delivery: "failed", failure: { retryable: true } }));
    rerender(ROOM_1);
    expect(keptUnsettled(keyOf(ACC_A))[0]?.delivery).toBe("failed");
    await waitFor(() => expect(lastText(result.current.messages)).toMatchObject({ text: "báo giá", delivery: "failed" }));
  });

  it("a message queued as the verified key changes is sent once, also after the first key returns", async () => {
    const send = vi.fn(() => {
      history.mockReturnValue({ messages: [{ role: "user", content: "một lần" }] });
      return { runId: "r1" };
    });
    const { result, verify, setConnection, showCard, history } = await open({ "chat.send": send });
    const moved = { ...ACC_A, where: "sg-2" };
    // One commit brings the new key, the message and a card.
    act(() => {
      result.current.send("một lần");
      showCard(1);
      verify(moved);
    });
    expect(keptCards(keyOf(ACC_A))).toBeUndefined();
    act(() => setConnection("connected"));
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    // History now holds it, so nothing on screen says it was sent from here.
    await act(() => result.current.reloadHistory());
    await waitFor(() => expect(result.current.messages.every((m) => m.delivery === undefined)).toBe(true));

    verify(ACC_A);
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
    expect(send).toHaveBeenCalledTimes(1);
    expect(unsettledCount()).toBe(0);
    await announceSignOut(moved);
  });
});
