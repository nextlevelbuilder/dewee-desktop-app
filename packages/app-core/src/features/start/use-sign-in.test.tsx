// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import HomeScreen from "../../screens/home";
import LoginScreen from "../../screens/login";
import { loginMessages } from "../../screens/login/messages";
import { useSession } from "../../shell/session";
import type { SignInAdapter } from "./sign-in-adapter";
import { SignInFailure, type SignInHint } from "./sign-in-flow";
import { createFakeAdapter, createTestRuntime, renderScreen, stubMatchMedia, TEST_ACCOUNT, testServer } from "./test-runtime.test-utils";

beforeAll(stubMatchMedia);
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  useSession.getState().setSession(null, null);
});

/** Login (and Home at "/") on a stable runtime whose host provides `adapter`. */
function renderWithAdapter(adapter: SignInAdapter, state?: unknown) {
  const { runtime } = createTestRuntime({ demo: false });
  return renderScreen(runtime, <LoginScreen />, "/login", {
    adapter,
    state,
    routes: [
      { path: "/", element: <HomeScreen /> },
      { path: "/devices", element: <output data-testid="devices" /> },
    ],
  });
}

async function settle(ms = 50) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

describe("sign-in adapter seam", () => {
  it("uses a host-provided adapter outside the demo runtime, with reopen and expiry", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { adapter, signals } = createFakeAdapter();
    renderWithAdapter(adapter);
    expect(screen.queryByText("Sign-in isn't available in this version of the app yet")).toBeNull();
    fireEvent.click(screen.getByText("Continue with Dewee"));
    await settle();
    expect(screen.getByText("Waiting for browser")).toBeTruthy();
    expect(screen.getByRole("timer").textContent).toMatch(/Link expires in 0:0\d/);
    const reopen = screen.getByText("Open browser again").closest("button") as HTMLButtonElement;
    expect(reopen.getAttribute("aria-disabled")).toBeNull();
    fireEvent.click(reopen);
    expect(adapter.reopen).toHaveBeenCalledTimes(1);
    await settle(2500);
    expect(screen.getByText("The sign-in link expired. Nothing was saved.")).toBeTruthy();
    expect(signals.at(-1)?.aborted).toBe(true);
    expect(useSession.getState().user).toBeNull();
  });

  it("explains while waiting that the browser may run under another account, until that no longer applies", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let hint: ((value: SignInHint | null) => void) | undefined;
    const { adapter } = createFakeAdapter({
      begin: (_server, { signal, onWaiting, onHint }) => {
        onWaiting(Date.now() + 60_000);
        hint = onHint;
        return new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
        });
      },
    });
    renderWithAdapter(adapter);
    fireEvent.click(screen.getByText("Continue with Dewee"));
    await settle();
    const text = /hasn't heard from a browser under your computer account yet/;
    expect(screen.queryByText(text)).toBeNull();
    act(() => hint?.("other-account"));
    expect(screen.getByText(text)).toBeTruthy();
    // The person can still cancel; nothing else changes.
    expect(screen.getByText("Cancel")).toBeTruthy();
    act(() => hint?.(null));
    expect(screen.queryByText(text)).toBeNull();
    act(() => hint?.("other-account"));
    fireEvent.click(screen.getByText("Cancel"));
    await settle();
    expect(screen.queryByText(text)).toBeNull();
    // A hint that arrives after the attempt ended is ignored.
    act(() => hint?.("other-account"));
    expect(screen.queryByText(text)).toBeNull();
  });

  it("lands on Home once the adapter reports the completed session", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const fake = createFakeAdapter({
      begin: async () => {
        fake.setSession({ status: "signed-in", account: TEST_ACCOUNT });
        return TEST_ACCOUNT;
      },
    });
    const { router } = renderWithAdapter(fake.adapter);
    fireEvent.click(screen.getByText("Continue with Dewee"));
    await settle();
    expect(router.state.location.pathname).toBe("/");
    expect(screen.getByText("Your Home summary isn't available in this version of the app yet")).toBeTruthy();
    expect(useSession.getState().user?.name).toBe("Lan");
  });

  describe("returning after sign-in", () => {
    function completingAdapter() {
      const fake = createFakeAdapter({
        begin: async () => {
          fake.setSession({ status: "signed-in", account: TEST_ACCOUNT });
          return TEST_ACCOUNT;
        },
      });
      return fake.adapter;
    }

    it("returns to the page that sent the user to sign in", async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      const { router } = renderWithAdapter(completingAdapter(), { from: "/devices" });
      fireEvent.click(screen.getByText("Continue with Dewee"));
      await settle();
      expect(router.state.location.pathname).toBe("/devices");
      expect(screen.getByTestId("devices")).toBeTruthy();
      expect(router.state.historyAction).toBe("REPLACE");
    });

    it("falls back to Home without a return page", async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      const { router } = renderWithAdapter(completingAdapter());
      fireEvent.click(screen.getByText("Continue with Dewee"));
      await settle();
      expect(router.state.location.pathname).toBe("/");
    });

    it.each<unknown>(["//evil.example/steal", "/login?again=1", { pathname: "/devices" }])(
      "goes Home instead of returning to %j",
      async (from) => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        const { router } = renderWithAdapter(completingAdapter(), { from });
        fireEvent.click(screen.getByText("Continue with Dewee"));
        await settle();
        expect(router.state.location.pathname).toBe("/");
      },
    );
  });

  it("reports a failed account list with retry instead of claiming there are none", async () => {
    let fail = true;
    const { adapter } = createFakeAdapter({
      listAccounts: async () => {
        if (fail) throw new Error("storage locked");
        return [TEST_ACCOUNT];
      },
    });
    renderWithAdapter(adapter);
    expect((await screen.findByText("Couldn't load the accounts on this device.")).closest("[role=alert]")).toBeTruthy();
    expect(screen.queryByText("No accounts yet. Accounts you sign in to appear here.")).toBeNull();
    fail = false;
    fireEvent.click(screen.getByText("Try again"));
    expect(await screen.findByLabelText("Switch to Lan · Test Workspace")).toBeTruthy();
  });

  it("explains an unreachable server and keeps nobody signed in", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { adapter } = createFakeAdapter({
      discover: async () => {
        throw new SignInFailure("unreachable");
      },
    });
    renderWithAdapter(adapter);
    fireEvent.click(screen.getByText("Continue with Dewee"));
    await settle();
    expect(screen.getByRole("alert").textContent).toContain("Couldn't reach dewee.sh. Check VPN or office network");
    expect(screen.getByText("Start again")).toBeTruthy();
    expect(useSession.getState().user).toBeNull();
  });

  it("explains a server that does not offer sign-in for this app", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { adapter } = createFakeAdapter({
      discover: async () => {
        throw new SignInFailure("not-offered");
      },
    });
    renderWithAdapter(adapter);
    fireEvent.click(screen.getByText("Continue with Dewee"));
    await settle();
    expect(screen.getByRole("alert").textContent).toContain("dewee.sh doesn't offer sign-in for this app yet.");
    expect(useSession.getState().user).toBeNull();
  });

  it("names no version when the server does not report one", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const begin = vi.fn(() => new Promise<never>(() => {}));
    const { adapter } = createFakeAdapter({
      discover: async (origin, kind) => testServer(origin, kind, { version: "", requiredVersion: "" }),
      begin,
    });
    renderWithAdapter(adapter);
    fireEvent.click(screen.getByText("Continue with Dewee"));
    await settle();
    expect(screen.getByText("Dewee · offers sign-in for this app")).toBeTruthy();
    expect(screen.queryByText(/Dewee {2}·/)).toBeNull();
  });

  it("does not call an incompatible server compatible and names the version it needs", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const begin = vi.fn();
    const { adapter } = createFakeAdapter({
      discover: async (origin, kind) => testServer(origin, kind, { version: "3.9", requiredVersion: "4.1", compatible: false }),
      begin,
    });
    renderWithAdapter(adapter);
    fireEvent.click(screen.getByText("Continue with Dewee"));
    await settle();
    expect(screen.queryByText(/compatible with this app/)).toBeNull();
    expect(screen.getByText("Dewee 3.9 · this app needs Dewee 4.1 or newer")).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toContain("This server runs Dewee 3.9. This app needs Dewee 4.1 or newer.");
    expect(begin).not.toHaveBeenCalled();
    expect(useSession.getState().user).toBeNull();
  });

  it.each([
    [new SignInFailure("denied"), "Sign-in was declined in the browser. Nothing was saved."],
    [
      new SignInFailure("secure-store"),
      "Dewee can't use this device's secure storage, so it can't keep you signed in. Make sure this device's secure storage is unlocked and running, then try again. Nothing was saved.",
    ],
    [
      new SignInFailure("account-limit"),
      "This computer already keeps as many Dewee accounts as it can. Sign out of one you no longer use, then try again.",
    ],
    [
      new SignInFailure("local-check"),
      "This computer blocks a check Dewee needs to sign you in safely, so Dewee stopped signing in. Sign in on another device, or ask whoever manages this computer for help. Nothing was saved.",
    ],
    [new Error("socket closed"), "Sign-in didn't finish. Nothing was saved."],
  ])("explains a failed browser step (%s) and offers to start again", async (failure, message) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const begin = vi.fn(async () => {
      throw failure;
    });
    const { adapter } = createFakeAdapter({ begin });
    renderWithAdapter(adapter);
    fireEvent.click(screen.getByText("Continue with Dewee"));
    await settle();
    expect(screen.getByText(message)).toBeTruthy();
    fireEvent.click(screen.getByText("Start again"));
    await settle();
    expect(begin).toHaveBeenCalledTimes(2);
    expect(useSession.getState().user).toBeNull();
  });

  it.each([
    ["keychain", "Dewee can't use your Keychain, so it can't keep you signed in. Make sure your Keychain is unlocked"],
    ["credential-manager", "Dewee can't use Windows Credential Manager, so it can't keep you signed in."],
    ["secret-service", "Dewee can't use your keyring (Secret Service), so it can't keep you signed in."],
  ] as const)("names the platform's secure store (%s) when it is unavailable", async (secureStore, message) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { adapter } = createFakeAdapter({
      secureStore,
      begin: async () => {
        throw new SignInFailure("secure-store");
      },
    });
    renderWithAdapter(adapter);
    fireEvent.click(screen.getByText("Continue with Dewee"));
    await settle();
    expect(screen.getByRole("alert").textContent).toContain(message);
  });

  it.each([
    [
      "local-copy-pending",
      "You're signed out. Dewee couldn't delete the saved sign-in from your Keychain yet. It won't sign this account back in, and deletes the copy the next time it can use your Keychain.",
    ],
    [
      "local-copy-kept",
      "You're signed out here, but this device may still hold the sign-in: Dewee couldn't delete it from your Keychain or record that it should.",
    ],
    [
      "record-unreadable",
      "Dewee couldn't read its record of signed-out accounts, so it signed out the accounts on this computer to be safe. Sign in again to continue.",
    ],
    [
      "record-unavailable",
      "Dewee couldn't open its record of signed-out accounts just now, so it didn't sign you back in. Nothing was signed out.",
    ],
    ["ended-for-safety", "Dewee signed you out to keep your account safe: the connection dropped while your sign-in was being renewed."],
  ] as const)("tells the person how the last session ended (%s)", (notice, message) => {
    const { adapter } = createFakeAdapter({ secureStore: "keychain" }, { status: "signed-out", notice });
    renderWithAdapter(adapter);
    expect(screen.getByText("Signed out")).toBeTruthy();
    expect(screen.getByRole("status").textContent).toContain(message);
  });

  it("names the entries to delete only as the host names them", () => {
    const named = createFakeAdapter(
      { secureStore: "keychain", secureStoreEntry: "sh.dewee.desktop.beta" },
      { status: "signed-out", notice: "local-copy-kept" },
    );
    const { unmount } = renderWithAdapter(named.adapter);
    expect(screen.getByRole("status").textContent).toContain(
      "You can also delete the entries named sh.dewee.desktop.beta in your Keychain.",
    );
    unmount();
    const unnamed = createFakeAdapter({ secureStore: "keychain" }, { status: "signed-out", notice: "local-copy-kept" });
    renderWithAdapter(unnamed.adapter);
    const text = screen.getByRole("status").textContent ?? "";
    expect(text).toContain("sign out again once your Keychain is unlocked.");
    expect(text).not.toContain("delete the entries");
    expect(loginMessages.vi.noticeDeleteEntries).toContain("{entry}");
  });

  it("does not promise that signing in again repairs a damaged record", () => {
    const { adapter } = createFakeAdapter({ secureStore: "keychain" }, { status: "signed-out", notice: "record-unreadable" });
    renderWithAdapter(adapter);
    const text = screen.getByRole("status").textContent ?? "";
    expect(text.endsWith("Sign in again to continue.")).toBe(true);
    expect(text).not.toMatch(/fix|repair/i);
    const vi = loginMessages.vi.noticeRecordUnreadable;
    expect(vi.endsWith("Hãy đăng nhập lại để tiếp tục.")).toBe(true);
    expect(vi).not.toContain("sửa lại");
  });

  it("shows no notice after an ordinary sign-out", () => {
    const { adapter } = createFakeAdapter();
    renderWithAdapter(adapter);
    expect(screen.queryByText("Signed out")).toBeNull();
  });

  it("retries a failed account switch with Start again", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const switchTo = vi.fn(async () => {
      throw new SignInFailure("failed");
    });
    const { adapter } = createFakeAdapter({ listAccounts: async () => [TEST_ACCOUNT], switchTo });
    renderWithAdapter(adapter);
    await settle();
    expect(screen.queryByText("DEMO DATA")).toBeNull();
    fireEvent.click(screen.getByLabelText("Switch to Lan · Test Workspace"));
    await settle();
    expect(screen.getByText("Sign-in didn't finish. Nothing was saved.")).toBeTruthy();
    fireEvent.click(screen.getByText("Start again"));
    await settle();
    expect(switchTo).toHaveBeenCalledTimes(2);
    expect(switchTo).toHaveBeenLastCalledWith(TEST_ACCOUNT.id, expect.any(AbortSignal));
    expect(useSession.getState().user).toBeNull();
  });

  it("marks the reopen control off, with its reason, when the host cannot reopen the browser", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { adapter } = createFakeAdapter({ reopen: undefined });
    renderWithAdapter(adapter);
    fireEvent.click(screen.getByText("Continue with Dewee"));
    await settle();
    const reopen = screen.getByText("Open browser again").closest("button") as HTMLButtonElement;
    expect(reopen.disabled).toBe(false);
    expect(reopen.getAttribute("aria-disabled")).toBe("true");
    expect(document.getElementById(reopen.getAttribute("aria-describedby") ?? "")?.textContent).toContain(
      "Reopening the browser isn't available on this device.",
    );
  });
});
