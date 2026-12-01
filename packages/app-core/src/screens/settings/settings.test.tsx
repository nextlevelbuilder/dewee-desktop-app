// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { peekDraft, writeDraft } from "../../features/conversation/drafts";
import { discardUnsettled, recordUnsettled, unsettledCount } from "../../features/conversation/unsettled";
import { announceSignOut, verifiedKey } from "../../features/conversation/verified-key";
import { type SignedInAccount, SignInFailure } from "../../features/start/sign-in-flow";
import {
  createFakeAdapter,
  createTestRuntime,
  renderScreen,
  restoreDemoSession,
  stubMatchMedia,
  TEST_ACCOUNT,
  TEST_USER,
  TEST_WORKSPACE,
} from "../../features/start/test-runtime.test-utils";
import { useSession } from "../../shell/session";
import SettingsScreen from "./index";

const OTHER_ACCOUNT: SignedInAccount = { ...TEST_ACCOUNT, id: "acc-other", user: { id: "u-other", name: "Minh" } };
const message = (id: string) => ({ id, author: { kind: "me" as const, name: "Lan" }, text: "chưa gửi", delivery: "unknown" as const });

/** One unsent message and one draft kept on this device for `account`. */
function keepUnsent(account: SignedInAccount) {
  recordUnsettled(verifiedKey(account, "conversation"), [message(`m-${account.id}`)], true);
  writeDraft(verifiedKey(account, "room:s-1"), "|room:s-1", `nháp của ${account.user.name}`);
}
const draftOf = (account: SignedInAccount) => peekDraft(verifiedKey(account, "room:s-1"), "|room:s-1");

beforeAll(stubMatchMedia);
afterEach(async () => {
  cleanup();
  discardUnsettled();
  await announceSignOut(TEST_ACCOUNT);
  await announceSignOut(OTHER_ACCOUNT);
  useSession.getState().setSession(null, null);
  await restoreDemoSession();
});

describe("settings", () => {
  it("switches theme through runtime preferences", () => {
    const { runtime } = createTestRuntime({ demo: false });
    renderScreen(runtime, <SettingsScreen version="1.2.3" />, "/settings");
    fireEvent.click(screen.getByLabelText("Lamplight"));
    expect(runtime.preferences.getState().theme).toBe("dark");
    fireEvent.click(screen.getByLabelText("Paper"));
    expect(runtime.preferences.getState().theme).toBe("light");
  });

  it("switches language and re-renders in Vietnamese", () => {
    const { runtime } = createTestRuntime({ demo: false });
    renderScreen(runtime, <SettingsScreen version="1.2.3" />, "/settings");
    fireEvent.change(screen.getByLabelText("Language"), { target: { value: "vi" } });
    expect(runtime.preferences.getState().locale).toBe("vi");
    expect(screen.getByText("Giao diện")).toBeTruthy();
  });

  it("shows the build version without claiming signing or an update", () => {
    const { runtime, opened } = createTestRuntime({ demo: false });
    renderScreen(runtime, <SettingsScreen version="1.2.3" />, "/settings");
    expect(screen.getByText("Dewee 1.2.3")).toBeTruthy();
    expect(screen.getByText("Updates: not configured in this build")).toBeTruthy();
    expect(screen.queryByText(/signed by/i)).toBeNull();
    expect(screen.queryByText(/restart to update/i)).toBeNull();
    fireEvent.click(screen.getByText("Release notes"));
    expect(opened).toEqual(["https://github.com/nextlevelbuilder/dewee-desktop-app/releases"]);
  });

  it("offers sign-in instead of sign-out when nobody is signed in", () => {
    const { runtime } = createTestRuntime({ demo: false });
    renderScreen(runtime, <SettingsScreen />, "/settings");
    expect(screen.queryByText("Sign out of this account")).toBeNull();
    expect(screen.getByText("You're not signed in")).toBeTruthy();
  });

  it("signs out through the demo adapter only after confirmation", async () => {
    useSession.getState().setSession(TEST_USER, TEST_WORKSPACE);
    const { runtime } = createTestRuntime({ demo: true });
    const { router } = renderScreen(runtime, <SettingsScreen />, "/settings");
    fireEvent.click(await screen.findByText("Sign out of this account"));
    expect(screen.getByText("Demo: this ends the sample session only.")).toBeTruthy();
    fireEvent.click(screen.getByText("Cancel"));
    expect(useSession.getState().user).not.toBeNull();
    fireEvent.click(screen.getByText("Sign out of this account"));
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Sign out" }));
    await waitFor(() => expect(screen.getByTestId("navigated")).toBeTruthy());
    expect(useSession.getState().user).toBeNull();
    expect(router.state.historyAction).toBe("REPLACE");
  });

  it("asks the host adapter to sign out and keeps the session and everything kept for it when that fails", async () => {
    useSession.getState().setSession(TEST_ACCOUNT.user, TEST_ACCOUNT.workspace);
    keepUnsent(TEST_ACCOUNT);
    const signOut = vi.fn(async () => {
      throw new SignInFailure("failed");
    });
    const fake = createFakeAdapter({ signOut }, { status: "signed-in", account: TEST_ACCOUNT });
    const { runtime } = createTestRuntime({ demo: false });
    const { router } = renderScreen(runtime, <SettingsScreen />, "/settings", { adapter: fake.adapter });
    expect(screen.queryByText("Demo: this ends the sample session only.")).toBeNull();
    fireEvent.click(screen.getByText("Sign out of this account"));
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Sign out" }));
    expect((await screen.findByRole("alert")).textContent).toBe("Couldn't sign out. You're still signed in on this device; try again.");
    expect(signOut).toHaveBeenCalledWith(TEST_ACCOUNT.id, expect.any(AbortSignal));
    expect(useSession.getState().user?.name).toBe("Lan");
    expect(router.state.location.pathname).toBe("/settings");
    expect(unsettledCount()).toBe(1);
    expect(draftOf(TEST_ACCOUNT)).toBe("nháp của Lan");
  });

  it("warns before sign-out discards this account's unsent messages and drafts, and discards only those once it completes", async () => {
    useSession.getState().setSession(TEST_ACCOUNT.user, TEST_ACCOUNT.workspace);
    keepUnsent(TEST_ACCOUNT);
    // Another account's hidden messages and drafts are not this sign-out's to discard.
    keepUnsent(OTHER_ACCOUNT);
    const fake = createFakeAdapter({}, { status: "signed-in", account: TEST_ACCOUNT });
    const { runtime } = createTestRuntime({ demo: false });
    renderScreen(runtime, <SettingsScreen />, "/settings", { adapter: fake.adapter });
    fireEvent.click(screen.getByText("Sign out of this account"));
    expect(within(screen.getByRole("dialog")).getByText(/Unsent messages on this device: 1\./)).toBeTruthy();
    expect(within(screen.getByRole("dialog")).getByText(/Drafts on this device: 1\./)).toBeTruthy();
    fireEvent.click(screen.getByText("Cancel"));
    expect(unsettledCount()).toBe(2);

    fireEvent.click(screen.getByText("Sign out of this account"));
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Sign out" }));
    await waitFor(() => expect(useSession.getState().user).toBeNull());
    await waitFor(() => expect(unsettledCount()).toBe(1));
    expect(draftOf(TEST_ACCOUNT)).toBe("");
    expect(draftOf(OTHER_ACCOUNT)).toBe("nháp của Minh");
  });

  it("ends on sign-in with nothing left when sign-out finishes after Settings closed", async () => {
    let finish: () => void = () => {};
    const fake = createFakeAdapter(
      {
        signOut: () =>
          new Promise<void>((resolve) => {
            finish = () => {
              fake.setSession({ status: "signed-out" });
              resolve();
            };
          }),
      },
      { status: "signed-in", account: TEST_ACCOUNT },
    );
    const { runtime } = createTestRuntime({ demo: false });
    const { router, queryClient } = renderScreen(runtime, <SettingsScreen />, "/settings", {
      adapter: fake.adapter,
      routes: [{ path: "/chat", element: <output data-testid="chat" /> }],
    });
    queryClient().setQueryData(["rooms"], ["room of Lan"]);
    fireEvent.click(screen.getByText("Sign out of this account"));
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Sign out" }));
    expect(screen.getByText("Signing out…")).toBeTruthy();
    await act(() => router.navigate("/chat"));
    expect(screen.getByTestId("chat")).toBeTruthy();
    act(() => finish());
    await waitFor(() => expect(router.state.location.pathname).toBe("/login"));
    expect(router.state.historyAction).toBe("REPLACE");
    expect(useSession.getState().user).toBeNull();
    expect(queryClient().getQueryData(["rooms"])).toBeUndefined();
  });

  it("shows unavailable controls as reachable, described and unchangeable", async () => {
    useSession.getState().setSession(TEST_USER, TEST_WORKSPACE);
    const { runtime } = createTestRuntime({ demo: true });
    renderScreen(runtime, <SettingsScreen />, "/settings");
    expect(await screen.findByText(/Windows PC · last active 3 days ago/)).toBeTruthy();
    const deviceSignOut = screen.getByRole("button", { name: "Sign out" });
    expect(deviceSignOut.getAttribute("aria-disabled")).toBe("true");
    expect(document.getElementById(deviceSignOut.getAttribute("aria-describedby") ?? "")?.textContent).toContain(
      "Signing out other devices needs session management on your server.",
    );
    const crash = screen.getByRole("checkbox", { name: /Anonymous crash reports/ }) as HTMLInputElement;
    expect(crash.disabled).toBe(false);
    expect(crash.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(crash);
    expect(crash.checked).toBe(false);
  });
});
