// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import SettingsScreen from "../../screens/settings";
import { useSession } from "../../shell/session";
import { SessionScoped } from "../start/session-observer";
import type { SignedInAccount } from "../start/sign-in-flow";
import { createFakeAdapter, createTestRuntime, renderScreen, stubMatchMedia, TEST_ACCOUNT } from "../start/test-runtime.test-utils";
import { Composer } from "./composer";
import { draftCount, MAX_DRAFT_CHARS, MAX_DRAFTS, peekDraft, writeDraft } from "./drafts";
import { announceSignOut, signOutsSettled } from "./verified-key";

const OTHER_WORKSPACE: SignedInAccount = { ...TEST_ACCOUNT, workspace: { id: "ws-other", name: "Other Workspace" } };
const OTHER_ACCOUNT: SignedInAccount = { ...TEST_ACCOUNT, id: "acc-other", user: { id: "u-other", name: "Minh" } };

/** A composer inside the shell's real session scope and observer, as every route renders. */
function setup(initial: SignedInAccount | null = TEST_ACCOUNT) {
  const fake = createFakeAdapter({}, initial ? { status: "signed-in", account: initial } : { status: "signed-out" });
  useSession.getState().setSession(TEST_ACCOUNT.user, TEST_ACCOUNT.workspace);
  const { runtime } = createTestRuntime({ demo: false });
  const { router } = renderScreen(
    runtime,
    <SessionScoped>
      <Composer draftKey="room:s-1" placeholder="Message" onSend={() => {}} />
    </SessionScoped>,
    "/chat/s-1",
    { adapter: fake.adapter, routes: [{ path: "/settings", element: <SettingsScreen /> }] },
  );
  const signIn = (account: SignedInAccount) => act(() => fake.setSession({ status: "signed-in", account }));
  const end = () => act(() => fake.setSession({ status: "signed-out" }));
  return { router, signIn, end };
}

/** The message another window of the app sends when `account` signs out there on purpose. */
const closing: (() => void)[] = [];
async function otherWindowSignsOut(account: SignedInAccount) {
  const heard: unknown[] = [];
  const peer = new BroadcastChannel("dewee:sign-out");
  peer.onmessage = (e) => heard.push(e.data);
  closing.push(() => peer.close());
  // Nothing is kept yet, so announcing here only captures the message on the wire.
  await announceSignOut(account);
  await waitFor(() => expect(heard).toHaveLength(1));
  return () => peer.postMessage(heard[0]);
}

const box = () => screen.getByRole("textbox", { name: "Message" }) as HTMLTextAreaElement;
const type = (text: string) => fireEvent.change(box(), { target: { value: text } });

beforeAll(stubMatchMedia);
afterEach(async () => {
  cleanup();
  for (const close of closing.splice(0)) close();
  // Each test starts without drafts: the sign-out path is the only one that drops them.
  await announceSignOut(TEST_ACCOUNT);
  await announceSignOut(OTHER_ACCOUNT);
  useSession.getState().setSession(null, null);
  vi.restoreAllMocks();
});

describe("composer drafts per workspace", () => {
  it("come back with their own workspace after a switch and never show in another", async () => {
    const { signIn } = setup();
    type("nháp cho workspace A");

    signIn(OTHER_WORKSPACE);
    await waitFor(() => expect(useSession.getState().workspace?.id).toBe("ws-other"));
    expect(box().value).toBe("");
    type("nháp cho workspace khác");

    signIn(TEST_ACCOUNT);
    await waitFor(() => expect(box().value).toBe("nháp cho workspace A"));
    signIn(OTHER_WORKSPACE);
    await waitFor(() => expect(box().value).toBe("nháp cho workspace khác"));
  });

  it("are never shown to another account", async () => {
    const { signIn } = setup();
    type("riêng của Lan");
    signIn(OTHER_ACCOUNT);
    await waitFor(() => expect(useSession.getState().user?.id).toBe("u-other"));
    expect(box().value).toBe("");
    signIn(TEST_ACCOUNT);
    await waitFor(() => expect(box().value).toBe("riêng của Lan"));
  });

  it("stay hidden after the session expires and come back when the same account signs in again", async () => {
    const { router, signIn, end } = setup();
    type("trước khi hết phiên");
    end();
    await waitFor(() => expect(router.state.location.pathname).toBe("/login"));

    // Another account signing in on this device never sees them.
    signIn(OTHER_ACCOUNT);
    await act(() => router.navigate("/chat/s-1"));
    await waitFor(() => expect(useSession.getState().user?.id).toBe("u-other"));
    expect(box().value).toBe("");

    end();
    await waitFor(() => expect(router.state.location.pathname).toBe("/login"));
    signIn(TEST_ACCOUNT);
    await act(() => router.navigate("/chat/s-1"));
    await waitFor(() => expect(box().value).toBe("trước khi hết phiên"));
  });

  it("are discarded when their account signs out on purpose, and only that account's", async () => {
    const { router, signIn } = setup();
    type("nháp của Lan");
    signIn(OTHER_ACCOUNT);
    await waitFor(() => expect(useSession.getState().user?.id).toBe("u-other"));
    type("nháp của Minh");

    await act(() => router.navigate("/settings"));
    fireEvent.click(await screen.findByText("Sign out of this account"));
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Sign out" }));
    await waitFor(() => expect(router.state.location.pathname).toBe("/login"));

    signIn(OTHER_ACCOUNT);
    await act(() => router.navigate("/chat/s-1"));
    await waitFor(() => expect(useSession.getState().user?.id).toBe("u-other"));
    expect(box().value).toBe("");
    // Lan did not sign out: her draft is still hers.
    signIn(TEST_ACCOUNT);
    await waitFor(() => expect(box().value).toBe("nháp của Lan"));
  });

  it("keep what was typed when the identity becomes verified", async () => {
    const { signIn } = setup(null);
    type("gõ trước khi xác minh");
    signIn(TEST_ACCOUNT);
    await waitFor(() => expect(useSession.getState().user?.id).toBe(TEST_ACCOUNT.user.id));
    expect(box().value).toBe("gõ trước khi xác minh");
    // Now kept under the verified key: a switch away and back restores it.
    signIn(OTHER_WORKSPACE);
    await waitFor(() => expect(box().value).toBe(""));
    signIn(TEST_ACCOUNT);
    await waitFor(() => expect(box().value).toBe("gõ trước khi xác minh"));
  });

  it("stay in memory only", async () => {
    const setItem = vi.spyOn(Storage.prototype, "setItem");
    const { signIn } = setup();
    type("không ghi xuống máy");
    signIn(OTHER_WORKSPACE);
    signIn(TEST_ACCOUNT);
    await waitFor(() => expect(box().value).toBe("không ghi xuống máy"));
    expect(setItem).not.toHaveBeenCalled();
  });

  it("never pair the adapter's identity with another workspace the shell moved to", async () => {
    const { signIn } = setup();
    type("nháp ở workspace cũ");
    // Onboarding opens a workspace it just created on the shell before the adapter reports it.
    act(() => useSession.getState().setSession(TEST_ACCOUNT.user, { id: "ws-new", name: "New" }));
    await waitFor(() => expect(box().value).toBe(""));
    type("gõ ở workspace mới");

    act(() => useSession.getState().setSession(TEST_ACCOUNT.user, TEST_ACCOUNT.workspace));
    await waitFor(() => expect(box().value).toBe("nháp ở workspace cũ"));
    // Text typed while the identities disagreed was never kept under the old workspace.
    signIn(OTHER_WORKSPACE);
    signIn(TEST_ACCOUNT);
    await waitFor(() => expect(box().value).toBe("nháp ở workspace cũ"));
  });

  it("are cleared from an open composer when their account is signed out on purpose", async () => {
    setup();
    type("nháp đang mở");
    await act(() => announceSignOut(TEST_ACCOUNT));
    expect(box().value).toBe("");
  });

  it("do not come back from a change in the same batch as the sign-out, and what is typed next is kept", async () => {
    const { router } = setup();
    type("nháp cũ");
    await act(async () => {
      void announceSignOut(TEST_ACCOUNT);
      type("nháp cũ thêm");
    });
    expect(box().value).toBe("");
    expect(draftCount()).toBe(0);
    type("nháp mới");
    await act(() => router.navigate("/settings"));
    await act(() => router.navigate("/chat/s-1"));
    expect(box().value).toBe("nháp mới");
  });

  it("are discarded once this window sees the sign-out another window announced while this composer was open", async () => {
    const signOutThere = await otherWindowSignsOut(TEST_ACCOUNT);
    const { router, signIn, end } = setup();
    type("nháp sẽ bị bỏ");
    // The message alone discards nothing while the account is still signed in here.
    signOutThere();
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
    await act(() => signOutsSettled());
    expect(box().value).toBe("nháp sẽ bị bỏ");

    // This window then sees the session end, which confirms it; the same account signing in again gets nothing back.
    end();
    await waitFor(() => expect(router.state.location.pathname).toBe("/login"));
    await waitFor(() => expect(draftCount(TEST_ACCOUNT)).toBe(0));
    signIn(TEST_ACCOUNT);
    await act(() => router.navigate("/chat/s-1"));
    await waitFor(() => expect(useSession.getState().user?.id).toBe(TEST_ACCOUNT.user.id));
    expect(box().value).toBe("");
  });

  it("are discarded when another window's sign-out arrives after this window saw the session end", async () => {
    const signOutThere = await otherWindowSignsOut(TEST_ACCOUNT);
    const { router, signIn, end } = setup();
    type("nháp bị bỏ sau");
    signIn(OTHER_ACCOUNT);
    await waitFor(() => expect(useSession.getState().user?.id).toBe("u-other"));
    type("nháp của Minh vẫn còn");
    end();
    await waitFor(() => expect(router.state.location.pathname).toBe("/login"));
    signOutThere();
    // Nobody is signed in here, which confirms the sign-out: Lan's draft goes before anyone signs in again.
    await waitFor(() => expect(draftCount(TEST_ACCOUNT)).toBe(0));

    signIn(OTHER_ACCOUNT);
    await act(() => router.navigate("/chat/s-1"));
    await waitFor(() => expect(box().value).toBe("nháp của Minh vẫn còn"));
    signIn(TEST_ACCOUNT);
    await waitFor(() => expect(useSession.getState().user?.id).toBe(TEST_ACCOUNT.user.id));
    await waitFor(() => expect(box().value).toBe(""));
  });
});

describe("draft limits", () => {
  const keys: string[] = [];
  const write = (key: string, text: string) => {
    keys.push(key);
    writeDraft(null, key, text);
  };
  afterEach(() => {
    for (const key of keys.splice(0)) writeDraft(null, key, "");
  });

  it("keep the drafts written most recently, by count", () => {
    for (let i = 0; i <= MAX_DRAFTS; i++) write(`limit|${i}`, `draft ${i}`);
    expect(peekDraft(null, "limit|0")).toBe("");
    expect(peekDraft(null, "limit|1")).toBe("draft 1");
    // Writing a draft again makes it the newest.
    write("limit|1", "draft 1 again");
    write("limit|extra", "one more");
    expect(peekDraft(null, "limit|1")).toBe("draft 1 again");
    expect(peekDraft(null, "limit|2")).toBe("");
  });

  it("keep the drafts written most recently, by size, and never drop the one written last", () => {
    const half = "a".repeat(MAX_DRAFT_CHARS / 2 + 1);
    write("size|1", half);
    write("size|2", half);
    expect(peekDraft(null, "size|1")).toBe("");
    expect(peekDraft(null, "size|2")).toBe(half);
    const huge = "b".repeat(MAX_DRAFT_CHARS * 2);
    write("size|3", huge);
    expect(peekDraft(null, "size|2")).toBe("");
    expect(peekDraft(null, "size|3")).toBe(huge);
  });
});
