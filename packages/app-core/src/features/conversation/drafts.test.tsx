// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import SettingsScreen from "../../screens/settings";
import { useSession } from "../../shell/session";
import { SessionScoped } from "../start/session-observer";
import type { SignedInAccount } from "../start/sign-in-flow";
import { createFakeAdapter, createTestRuntime, renderScreen, stubMatchMedia, TEST_ACCOUNT } from "../start/test-runtime.test-utils";
import { Composer } from "./composer";
import { announceSignOut } from "./verified-key";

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

const box = () => screen.getByRole("textbox", { name: "Message" }) as HTMLTextAreaElement;
const type = (text: string) => fireEvent.change(box(), { target: { value: text } });

beforeAll(stubMatchMedia);
afterEach(() => {
  cleanup();
  // Each test starts without drafts: the sign-out path is the only one that drops them.
  announceSignOut(TEST_ACCOUNT);
  announceSignOut(OTHER_ACCOUNT);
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
});
