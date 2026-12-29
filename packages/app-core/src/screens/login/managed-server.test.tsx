// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { ManagedServer } from "../../features/start/managed-server";
import type { SignInAdapter } from "../../features/start/sign-in-adapter";
import { DEWEE_CLOUD_ORIGIN, type SignedInAccount, SignInFailure } from "../../features/start/sign-in-flow";
import {
  createFakeAdapter,
  createTestRuntime,
  renderScreen,
  stubMatchMedia,
  TEST_ACCOUNT,
} from "../../features/start/test-runtime.test-utils";
import type { Platform } from "../../runtime";
import { useSession } from "../../shell/session";
import LoginScreen from "./index";
import { loginMessages } from "./messages";

beforeAll(stubMatchMedia);
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  useSession.getState().setSession(null, null);
});

const CORP = { origin: "https://chat.corp.example:8443", host: "chat.corp.example:8443", cloud: false };
const FACTS = { restoreSkipped: null, excludedAccounts: [] as string[], log: null, pinNotEnforced: false };
const locked = (over: Partial<ManagedServer> = {}): ManagedServer =>
  ({ state: "set", server: CORP, locked: true, ...FACTS, ...over }) as ManagedServer;
const preset = (server = CORP): ManagedServer => ({ state: "set", server, locked: false, ...FACTS });
const invalid = (over: Partial<ManagedServer> = {}): ManagedServer =>
  ({
    state: "invalid",
    source: "HKLM\\SOFTWARE\\Policies\\Dewee\\Desktop",
    problems: ['unknown setting "LockSever"'],
    ...FACTS,
    log: "C:\\Users\\me\\AppData\\Local\\sh.dewee.desktop\\logs\\desktop.log",
    ...over,
  }) as ManagedServer;

const OTHER: SignedInAccount = {
  id: "acc-other",
  user: { id: "u-other", name: "Minh" },
  workspace: { id: "ws-other", name: "Other" },
  server: "self-hosted",
  where: "other.example",
};

function renderLogin(
  managedServer: ManagedServer | undefined,
  adapter?: SignInAdapter,
  opts: { platform?: Platform; locale?: "en" | "vi" } = {},
) {
  const { runtime } = createTestRuntime({ demo: false, platform: opts.platform, locale: opts.locale });
  if (managedServer) runtime.managedServer = managedServer;
  return renderScreen(runtime, <LoginScreen />, "/login", { adapter: adapter ?? createFakeAdapter().adapter });
}

async function settle(ms = 50) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

describe("a preset the person may change", () => {
  it("selects the organization's server and keeps the choice open", () => {
    renderLogin(preset());
    expect(screen.getByText("Set by your organization")).toBeTruthy();
    expect(
      screen.getByText(/Your organization set up Dewee to use chat\.corp\.example:8443\. You can still choose another server\./),
    ).toBeTruthy();
    // The self-hosted disclosure lands open on the organization's server.
    const toggle = screen.getByRole("button", { name: "Using a self-hosted server?" });
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect((screen.getByLabelText("Server address") as HTMLInputElement).value).toBe("chat.corp.example:8443");
    expect(screen.getByText("Continue with company SSO")).toBeTruthy();
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByLabelText("Server address")).toBeNull();
    expect(screen.getByText("Continue with Dewee")).toBeTruthy();
  });

  it("selects Dewee Cloud when the preset is this build's Dewee Cloud", () => {
    const host = new URL(DEWEE_CLOUD_ORIGIN).host;
    renderLogin(preset({ origin: DEWEE_CLOUD_ORIGIN, host, cloud: true }));
    expect(screen.getByRole("button", { name: "Using a self-hosted server?" }).getAttribute("aria-expanded")).toBe("false");
    expect(screen.getByText("Continue with Dewee")).toBeTruthy();
    expect(screen.queryByLabelText("Server address")).toBeNull();
  });
});

describe("a locked preset", () => {
  it("offers only the organization's server and signs in there", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const begin = vi.fn<SignInAdapter["begin"]>(() => new Promise(() => {}));
    const { adapter } = createFakeAdapter({ begin });
    renderLogin(locked(), adapter);
    expect(screen.queryByRole("button", { name: "Using a self-hosted server?" })).toBeNull();
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.getByText("Your organization set this server. It can't be changed on this computer.")).toBeTruthy();
    expect(screen.getByText("chat.corp.example:8443")).toBeTruthy();
    const check = screen.getByText("Check").closest("button") as HTMLButtonElement;
    expect(document.getElementById(check.getAttribute("aria-describedby") ?? "")?.textContent).toContain("can't be changed");
    fireEvent.click(screen.getByText("Continue with company SSO"));
    await settle();
    expect(begin).toHaveBeenCalledTimes(1);
    expect(begin.mock.calls[0]?.[0].origin).toBe(CORP.origin);
  });

  it("explains the host's refusal with the server the organization allows", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { adapter } = createFakeAdapter({
      begin: async () => {
        throw new SignInFailure("managed-server");
      },
    });
    renderLogin(locked(), adapter);
    fireEvent.click(screen.getByText("Continue with company SSO"));
    await settle();
    expect(screen.getByText("Your organization only allows chat.corp.example:8443 on this computer.")).toBeTruthy();
    expect(screen.queryByText("Sign-in didn't finish. Nothing was saved.")).toBeNull();
  });

  it("keeps an excluded account listed but not switchable, and says why", async () => {
    const switchTo = vi.fn<SignInAdapter["switchTo"]>();
    const { adapter } = createFakeAdapter({ listAccounts: async () => [TEST_ACCOUNT, OTHER], switchTo });
    renderLogin(locked({ excludedAccounts: [OTHER.id] }), adapter);
    const blocked = (await screen.findByLabelText("Switch to Minh · Other")) as HTMLButtonElement;
    expect(blocked.getAttribute("aria-disabled")).toBe("true");
    expect(document.getElementById(blocked.getAttribute("aria-describedby") ?? "")?.textContent).toBe(
      "Set by your organization: this computer only uses chat.corp.example:8443.",
    );
    const open = screen.getByLabelText("Switch to Lan · Test Workspace") as HTMLButtonElement;
    expect(open.disabled).toBe(false);
    expect(open.getAttribute("aria-disabled")).toBeNull();
    expect(open.getAttribute("aria-describedby")).toBeNull();
    fireEvent.click(blocked);
    expect(switchTo).not.toHaveBeenCalled();
  });

  it("is shown in Vietnamese", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { adapter } = createFakeAdapter({
      begin: async () => {
        throw new SignInFailure("managed-server");
      },
    });
    renderLogin(locked({ restoreSkipped: "https://other.example" }), adapter, { locale: "vi" });
    expect(screen.getByText(loginMessages.vi.presetLabel)).toBeTruthy();
    expect(screen.getByText(loginMessages.vi.presetLocked)).toBeTruthy();
    expect(
      screen.getByText(
        "Bạn đã đăng nhập vào other.example, máy chủ mà tổ chức của bạn không cho phép dùng trên máy tính này. Tài khoản đó vẫn được giữ lại, nhưng bạn cần đăng nhập vào chat.corp.example:8443.",
      ),
    ).toBeTruthy();
    fireEvent.click(screen.getByText(loginMessages.vi.continue));
    await settle();
    expect(screen.getByText("Tổ chức của bạn chỉ cho phép dùng chat.corp.example:8443 trên máy tính này.")).toBeTruthy();
  });
});

describe("signing out an account the organization excludes", () => {
  /**
   * An adapter whose stored list drops an account once its sign-out succeeds. A custom
   * `signOut` drops it with `drop`. With `listMs`, the list answers after that long, like
   * a real IPC round-trip, so a reload shows the placeholder for a moment.
   */
  function storing(
    accounts: SignedInAccount[],
    signOut?: (id: string, drop: (id: string) => void) => ReturnType<SignInAdapter["signOut"]>,
    listMs?: number,
  ) {
    let stored = accounts;
    const drop = (id: string) => {
      stored = stored.filter((a) => a.id !== id);
    };
    const out = vi.fn<SignInAdapter["signOut"]>((id) => (signOut ? signOut(id, drop) : Promise.resolve(drop(id))));
    const listAccounts =
      listMs === undefined
        ? async () => stored
        : () => new Promise<SignedInAccount[]>((resolve) => setTimeout(() => resolve(stored), listMs));
    const fake = createFakeAdapter({ listAccounts, signOut: out });
    return { ...fake, signOut: out };
  }

  const THIRD: SignedInAccount = {
    id: "acc-third",
    user: { id: "u-third", name: "Hoa" },
    workspace: null,
    server: "self-hosted",
    where: "third.example",
  };

  /** A promise the test settles. */
  function deferred() {
    let resolve!: () => void;
    let reject!: (e: unknown) => void;
    const promise = new Promise<void>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  const removeButton = (label: string) => screen.getByRole("button", { name: `Sign out and remove ${label}` });

  /** Opens the confirmation from the focused button, as a keyboard user does, and confirms. */
  async function remove(label: string) {
    const button = await screen.findByRole("button", { name: `Sign out and remove ${label}` });
    button.focus();
    fireEvent.click(button);
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Sign out" }));
  }

  /** Waits until the list reloaded without the removed account, and its effects ran. */
  async function reloaded() {
    await waitFor(() => {
      expect(screen.queryByLabelText("Switch to Minh · Other")).toBeNull();
      expect(screen.getByLabelText("Switch to Hoa")).toBeTruthy();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
  }

  /** The card's live region, which says how the last removal ended. */
  const said = () => {
    // In any language: the accounts card's outcome line is its one atomic polite region.
    const region = document.querySelector('.card [aria-live="polite"][aria-atomic="true"]');
    if (!region) throw new Error("the accounts card has no live region");
    return region;
  };

  it("removes an excluded account and leaves the allowed one", async () => {
    const { adapter, signOut } = storing([TEST_ACCOUNT, OTHER]);
    renderLogin(locked({ excludedAccounts: [OTHER.id] }), adapter);
    // Only the excluded account offers it.
    expect(await screen.findByRole("button", { name: "Sign out and remove Minh · Other" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Sign out and remove Lan · Test Workspace" })).toBeNull();
    await remove("Minh · Other");
    await waitFor(() => expect(screen.queryByLabelText("Switch to Minh · Other")).toBeNull());
    expect(signOut).toHaveBeenCalledTimes(1);
    expect(signOut.mock.calls[0]?.[0]).toBe(OTHER.id);
    expect(screen.getByLabelText("Switch to Lan · Test Workspace")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("keeps focus on the button while it runs, then moves it to the list heading and says so", async () => {
    const out = deferred();
    const { adapter } = storing([TEST_ACCOUNT, OTHER], async (id, drop) => {
      await out.promise;
      drop(id);
    });
    renderLogin(locked({ excludedAccounts: [OTHER.id] }), adapter);
    await remove("Minh · Other");
    expect(said().textContent).toBe("");
    // Busy, not disabled: the dialog hands focus back to the button, which ignores clicks.
    const button = removeButton("Minh · Other");
    expect(document.activeElement).toBe(button);
    expect(button.getAttribute("aria-disabled")).toBe("true");
    expect(button.hasAttribute("disabled")).toBe(false);
    expect(button.textContent).toBe("Removing…");
    fireEvent.click(button);
    expect(screen.queryByRole("dialog")).toBeNull();
    await act(async () => out.resolve());
    await waitFor(() => expect(screen.queryByLabelText("Switch to Minh · Other")).toBeNull());
    expect(document.activeElement?.textContent).toMatch(/^Accounts (on this computer|in this browser)$/);
    expect(said().textContent).toBe("Minh · Other is signed out and removed from this device.");
  });

  it("says so when the account is still stored, keeps it listed, and returns lost focus to its button", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      // The host could not read the account's sign-in, so it signed nothing out.
      const out = deferred();
      const { adapter } = storing([OTHER], () => out.promise);
      renderLogin(locked({ excludedAccounts: [OTHER.id] }), adapter);
      await remove("Minh · Other");
      (document.activeElement as HTMLElement).blur();
      await act(async () => out.reject(new SignInFailure("secure-store")));
      expect((await screen.findByRole("alert")).textContent).toBe("Couldn't remove Minh · Other. It's still on this device; try again.");
      expect(screen.getByLabelText("Switch to Minh · Other")).toBeTruthy();
      await waitFor(() => expect(document.activeElement).toBe(removeButton("Minh · Other")));
      expect(removeButton("Minh · Other").getAttribute("aria-disabled")).toBeNull();
      expect(said().textContent).toBe("");
    } finally {
      warn.mockRestore();
    }
  });

  it.each([
    [
      "local-copy-pending",
      "Minh · Other is signed out. Dewee couldn't delete its saved sign-in from this device's secure storage yet. It won't sign this account back in, and deletes the copy the next time it can use this device's secure storage.",
    ],
    [
      "local-copy-kept",
      "Minh · Other is signed out here, but this device may still hold its sign-in: Dewee couldn't delete it from this device's secure storage or record that it should. It may be listed here again after Dewee restarts. If it is, sign out and remove it again once this device's secure storage is unlocked.",
    ],
  ] as const)("says what is left on the device when the secure store refused the deletion (%s)", async (notice, text) => {
    // As the host does: it withholds the account and resolves with what is left.
    const { adapter } = storing([OTHER], async (id, drop) => {
      drop(id);
      return notice;
    });
    renderLogin(locked({ excludedAccounts: [OTHER.id] }), adapter);
    await remove("Minh · Other");
    await waitFor(() => expect(screen.queryByLabelText("Switch to Minh · Other")).toBeNull());
    expect(said().textContent).toBe(text);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("says what is left in Vietnamese, in the same words as a sign-out of the account in use", async () => {
    const { adapter } = storing([OTHER], async (id, drop) => {
      drop(id);
      return "local-copy-kept";
    });
    renderLogin(locked({ excludedAccounts: [OTHER.id] }), adapter, { locale: "vi" });
    const button = await screen.findByRole("button", { name: "Đăng xuất và xóa Minh · Other" });
    button.focus();
    fireEvent.click(button);
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Đăng xuất" }));
    await waitFor(() => expect(said().textContent).toContain("Đã đăng xuất Minh · Other ở đây"));
    expect(said().textContent).toBe(
      loginMessages.vi.noticeLocalCopyKeptFor.replace("{account}", "Minh · Other").replaceAll("{store}", "kho bảo mật của thiết bị"),
    );
  });

  it("keeps each removal's state when another one reloads the list", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const third = deferred();
      const { adapter, signOut } = storing([OTHER, THIRD], async (id, drop) => (id === THIRD.id ? third.promise : drop(id)), 20);
      renderLogin(locked({ excludedAccounts: [OTHER.id, THIRD.id] }), adapter);
      await remove("Hoa");
      await remove("Minh · Other");
      await waitFor(() => expect(screen.queryByLabelText("Switch to Minh · Other")).toBeNull());
      // Remounted by the reload, still busy, and it sends no second sign-out.
      await reloaded();
      const button = removeButton("Hoa");
      expect(button.getAttribute("aria-disabled")).toBe("true");
      expect(button.textContent).toBe("Removing…");
      fireEvent.click(button);
      expect(screen.queryByRole("dialog")).toBeNull();
      await act(async () => third.reject(new SignInFailure("failed")));
      expect((await screen.findByRole("alert")).textContent).toBe("Couldn't remove Hoa. It's still on this device; try again.");
      expect(signOut.mock.calls.filter(([id]) => id === THIRD.id)).toHaveLength(1);
    } finally {
      warn.mockRestore();
    }
  });

  it("keeps saying a removal failed after the list reloads while the account is still stored", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { adapter } = storing(
        [OTHER, THIRD],
        async (id, drop) => {
          if (id === THIRD.id) throw new SignInFailure("failed");
          drop(id);
        },
        20,
      );
      renderLogin(locked({ excludedAccounts: [OTHER.id, THIRD.id] }), adapter);
      await remove("Hoa");
      await screen.findByRole("alert");
      await remove("Minh · Other");
      await reloaded();
      expect(screen.getByRole("alert").textContent).toBe("Couldn't remove Hoa. It's still on this device; try again.");
    } finally {
      warn.mockRestore();
    }
  });

  /** Lets a slowed list answer and the effects after it run. */
  async function settled() {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 60));
    });
  }

  it("keeps another account's open confirmation while a removal reloads the list", async () => {
    const out = deferred();
    const { adapter, signOut } = storing(
      [OTHER, THIRD],
      async (id, drop) => {
        if (id === OTHER.id) await out.promise;
        drop(id);
      },
      20,
    );
    renderLogin(invalid({ excludedAccounts: [] }), adapter);
    await remove("Minh · Other");
    const next = await screen.findByRole("button", { name: "Sign out and remove Hoa" });
    next.focus();
    fireEvent.click(next);
    const dialog = screen.getByRole("dialog");
    await act(async () => out.resolve());
    await waitFor(() => expect(screen.queryByLabelText("Switch to Minh · Other")).toBeNull());
    await settled();
    expect(screen.getByRole("dialog")).toBe(dialog);
    expect(dialog.contains(document.activeElement)).toBe(true);
    expect(signOut.mock.calls.filter(([id]) => id === THIRD.id)).toHaveLength(0);
    // Still the question it was: confirming it removes Hoa.
    fireEvent.click(within(dialog).getByRole("button", { name: "Sign out" }));
    await waitFor(() => expect(screen.queryByLabelText("Switch to Hoa")).toBeNull());
  });

  it("keeps focus on another control while a removal reloads the list", async () => {
    const out = deferred();
    const { adapter } = storing(
      [TEST_ACCOUNT, OTHER],
      async (id, drop) => {
        await out.promise;
        drop(id);
      },
      20,
    );
    renderLogin(locked({ excludedAccounts: [OTHER.id] }), adapter);
    await remove("Minh · Other");
    const allowed = screen.getByLabelText("Switch to Lan · Test Workspace");
    allowed.focus();
    await act(async () => out.resolve());
    await waitFor(() => expect(screen.queryByLabelText("Switch to Minh · Other")).toBeNull());
    await settled();
    expect(document.activeElement).toBe(allowed);
    expect(said().textContent).toBe("Minh · Other is signed out and removed from this device.");
  });

  it("keeps focus on another busy removal while one finishes", async () => {
    const first = deferred();
    const second = deferred();
    const { adapter } = storing(
      [OTHER, THIRD],
      async (id, drop) => {
        await (id === OTHER.id ? first.promise : second.promise);
        drop(id);
      },
      20,
    );
    renderLogin(locked({ excludedAccounts: [OTHER.id, THIRD.id] }), adapter);
    await remove("Minh · Other");
    await remove("Hoa");
    const busy = removeButton("Hoa");
    expect(document.activeElement).toBe(busy);
    await act(async () => first.resolve());
    await waitFor(() => expect(screen.queryByLabelText("Switch to Minh · Other")).toBeNull());
    await settled();
    expect(document.activeElement).toBe(busy);
    expect(busy.getAttribute("aria-disabled")).toBe("true");
    await act(async () => second.resolve());
    await waitFor(() => expect(screen.queryByLabelText("Switch to Hoa")).toBeNull());
  });

  it("takes a removed account off the list at once, before the reloaded list arrives", async () => {
    const { adapter } = storing([TEST_ACCOUNT, OTHER], undefined, 100);
    renderLogin(locked({ excludedAccounts: [OTHER.id] }), adapter);
    await remove("Minh · Other");
    await waitFor(() => expect(said().textContent).toBe("Minh · Other is signed out and removed from this device."));
    // The reload is still under way; the rest of the list stays.
    expect(screen.queryByLabelText("Switch to Minh · Other")).toBeNull();
    expect(screen.getByLabelText("Switch to Lan · Test Workspace")).toBeTruthy();
  });

  it("clears the last outcome at the next action, so the same outcome is said again", async () => {
    const { adapter } = storing([OTHER, THIRD], undefined, 20);
    renderLogin(invalid({ excludedAccounts: [] }), adapter);
    await remove("Minh · Other");
    await waitFor(() => expect(said().textContent).toBe("Minh · Other is signed out and removed from this device."));
    await settled();
    fireEvent.click(removeButton("Hoa"));
    expect(said().textContent).toBe("");
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Cancel" }));
    expect(said().textContent).toBe("");
  });

  /** Lets the test script the stored list's next answers, after the defaults of `storing`. */
  function scripted(fake: ReturnType<typeof storing>) {
    const list = vi.fn(fake.adapter.listAccounts);
    fake.adapter.listAccounts = list;
    return list;
  }
  const failedToLoad = () => screen.findByText("Couldn't load the accounts on this device.");

  it("closes an open confirmation when a loaded list no longer has its account", async () => {
    // What the host stores, as each list reads it: Hoa is removed in another window while
    // its confirmation is open here, then comes back.
    let view = [TEST_ACCOUNT, OTHER, THIRD];
    const first = deferred();
    const second = deferred();
    const signOut = vi.fn<SignInAdapter["signOut"]>((id) => (id === OTHER.id ? first.promise : second.promise));
    const { adapter } = createFakeAdapter({
      signOut,
      listAccounts: () => new Promise((resolve) => setTimeout(() => resolve(view), 20)),
    });
    renderLogin(invalid({ excludedAccounts: [] }), adapter);
    await remove("Minh · Other");
    await remove("Lan · Test Workspace");
    fireEvent.click(removeButton("Hoa"));
    expect(screen.getByRole("dialog")).toBeTruthy();
    view = [TEST_ACCOUNT];
    await act(async () => first.resolve());
    await waitFor(() => expect(screen.queryByLabelText("Switch to Hoa")).toBeNull());
    await settled();
    expect(screen.queryByRole("dialog")).toBeNull();
    // A later list has Hoa again: its old question does not come back by itself.
    view = [THIRD];
    await act(async () => second.resolve());
    await screen.findByLabelText("Switch to Hoa");
    await waitFor(() => expect(screen.queryByLabelText("Switch to Lan · Test Workspace")).toBeNull());
    await settled();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(signOut.mock.calls.filter(([id]) => id === THIRD.id)).toHaveLength(0);
  });

  it("does not reopen a confirmation by itself after a failed reload and Try again", async () => {
    const out = deferred();
    const fake = storing([OTHER, THIRD], async (id, drop) => {
      if (id === OTHER.id) await out.promise;
      drop(id);
    });
    const list = scripted(fake);
    renderLogin(invalid({ excludedAccounts: [] }), fake.adapter);
    await remove("Minh · Other");
    fireEvent.click(await screen.findByRole("button", { name: "Sign out and remove Hoa" }));
    expect(screen.getByRole("dialog")).toBeTruthy();
    // The removal's own check reads the list; the reload after it fails.
    list
      .mockImplementationOnce(async () => [THIRD])
      .mockImplementationOnce(async () => {
        throw new Error("store unavailable");
      });
    await act(async () => out.resolve());
    await failedToLoad();
    expect(screen.queryByRole("dialog")).toBeNull();
    // The dialog that held focus is gone: focus stays in the card, on its heading.
    const heading = /^Accounts (on this computer|in this browser)$/;
    expect(document.activeElement?.textContent).toMatch(heading);
    const retry = screen.getByRole("button", { name: "Try again" });
    retry.focus();
    fireEvent.click(retry);
    await screen.findByLabelText("Switch to Hoa");
    await settled();
    expect(screen.queryByRole("dialog")).toBeNull();
    // Try again is gone once the list loads: focus is back on the heading, not lost.
    expect(document.activeElement?.textContent).toMatch(heading);
    expect(fake.signOut.mock.calls.filter(([id]) => id === THIRD.id)).toHaveLength(0);
  });

  it("does not take focus back after the person blurred it", async () => {
    const fake = storing([OTHER], undefined, 20);
    const list = scripted(fake);
    const loads = list.getMockImplementation();
    list.mockImplementation(async () => {
      throw new Error("store unavailable");
    });
    renderLogin(locked({ excludedAccounts: [OTHER.id] }), fake.adapter);
    await failedToLoad();
    const retry = screen.getByRole("button", { name: "Try again" });
    retry.focus();
    await settled();
    // The person clicks an empty part of the page, then Try again with the pointer.
    retry.blur();
    await settled();
    if (loads) list.mockImplementation(loads);
    fireEvent.click(retry);
    await screen.findByLabelText("Switch to Minh · Other");
    await settled();
    expect(document.activeElement).toBe(document.body);
  });

  it("does not take focus back when the card re-renders right after the person blurred it", async () => {
    const fake = storing([OTHER], undefined, 20);
    const list = scripted(fake);
    const loads = list.getMockImplementation();
    list.mockImplementation(async () => {
      throw new Error("store unavailable");
    });
    renderLogin(locked({ excludedAccounts: [OTHER.id] }), fake.adapter);
    await failedToLoad();
    const retry = screen.getByRole("button", { name: "Try again" });
    retry.focus();
    await settled();
    if (loads) list.mockImplementation(loads);
    // The person clicks an empty part of the page; the card re-renders before any timer runs.
    retry.blur();
    fireEvent.click(retry);
    expect(document.activeElement).toBe(document.body);
    await screen.findByLabelText("Switch to Minh · Other");
    await settled();
    expect(document.activeElement).toBe(document.body);
  });

  it("returns focus to the heading when the engine reports removing what held it as a focusout", async () => {
    const fake = storing([OTHER], undefined, 20);
    const list = scripted(fake);
    const loads = list.getMockImplementation();
    list.mockImplementation(async () => {
      throw new Error("store unavailable");
    });
    renderLogin(locked({ excludedAccounts: [OTHER.id] }), fake.adapter);
    await failedToLoad();
    const retry = screen.getByRole("button", { name: "Try again" });
    retry.focus();
    await settled();
    if (loads) list.mockImplementation(loads);
    // Like some engines, report the focused element's removal while it is still attached.
    const removeChild = Node.prototype.removeChild;
    const spy = vi.spyOn(Node.prototype, "removeChild").mockImplementation(function <T extends Node>(this: Node, child: T) {
      const held = document.activeElement;
      if (held && child.contains(held)) held.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
      return removeChild.call(this, child) as T;
    });
    try {
      fireEvent.click(retry);
      await screen.findByLabelText("Switch to Minh · Other");
      await settled();
    } finally {
      spy.mockRestore();
    }
    expect(retry.isConnected).toBe(false);
    expect(document.activeElement?.textContent).toMatch(/^Accounts (on this computer|in this browser)$/);
  });

  it("leaves focus the person moved out of the accounts card where it is", async () => {
    const out = deferred();
    const fake = storing([OTHER, THIRD], async (id, drop) => {
      await out.promise;
      drop(id);
    });
    const list = scripted(fake);
    renderLogin(invalid({ excludedAccounts: [] }), fake.adapter);
    fireEvent.click(await screen.findByRole("button", { name: "Sign out and remove Hoa" }));
    expect(screen.getByRole("dialog")).toBeTruthy();
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Cancel" }));
    // Elsewhere on the page.
    const outside = document.body.appendChild(document.createElement("button"));
    try {
      outside.focus();
      await settled();
      await remove("Minh · Other");
      // The removal's own check reads the list; the reload after it fails.
      list
        .mockImplementationOnce(async () => [THIRD])
        .mockImplementationOnce(async () => {
          throw new Error("store unavailable");
        });
      outside.focus();
      await settled();
      await act(async () => out.resolve());
      await failedToLoad();
      await settled();
      expect(document.activeElement).toBe(outside);
    } finally {
      outside.remove();
    }
  });

  it("keeps saying a removal failed through a failed reload", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const fake = storing([OTHER, THIRD], async (id, drop) => {
        if (id === THIRD.id) throw new SignInFailure("failed");
        drop(id);
      });
      const list = scripted(fake);
      renderLogin(invalid({ excludedAccounts: [] }), fake.adapter);
      await remove("Hoa");
      await screen.findByText("Couldn't remove Hoa. It's still on this device; try again.");
      list
        .mockImplementationOnce(async () => [THIRD])
        .mockImplementationOnce(async () => {
          throw new Error("store unavailable");
        });
      await remove("Minh · Other");
      await failedToLoad();
      fireEvent.click(screen.getByRole("button", { name: "Try again" }));
      await screen.findByLabelText("Switch to Hoa");
      await settled();
      expect(screen.getByText("Couldn't remove Hoa. It's still on this device; try again.").getAttribute("role")).toBe("alert");
    } finally {
      warn.mockRestore();
    }
  });

  it("shows a removed account again when a later list has it", async () => {
    const fake = storing([TEST_ACCOUNT, OTHER]);
    const list = scripted(fake);
    renderLogin(locked({ excludedAccounts: [OTHER.id] }), fake.adapter);
    await screen.findByLabelText("Switch to Minh · Other");
    // Gone when the removal checks; back by the time the list reloads.
    list.mockImplementationOnce(async () => [TEST_ACCOUNT]).mockImplementationOnce(async () => [TEST_ACCOUNT, OTHER]);
    await remove("Minh · Other");
    await waitFor(() => expect(said().textContent).toBe("Minh · Other is signed out and removed from this device."));
    await settled();
    expect(screen.getByLabelText("Switch to Minh · Other")).toBeTruthy();
  });

  it("shows the placeholder while Try again loads the list", async () => {
    const fake = storing([OTHER], undefined, 20);
    const loads = fake.adapter.listAccounts;
    const list = scripted(fake);
    // Every first load fails (StrictMode runs the load twice); Try again then succeeds.
    list.mockImplementation(async () => {
      throw new Error("store unavailable");
    });
    renderLogin(locked({ excludedAccounts: [OTHER.id] }), fake.adapter);
    await failedToLoad();
    list.mockImplementation(loads);
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    const card = screen.getByText(/^Accounts (on this computer|in this browser)$/).closest(".card");
    expect(card?.querySelector('[aria-busy="true"]')).toBeTruthy();
    expect(screen.queryByText("Couldn't load the accounts on this device.")).toBeNull();
    await screen.findByLabelText("Switch to Minh · Other");
  });

  it("asks first, and cancelling changes nothing", async () => {
    const { adapter, signOut } = storing([OTHER]);
    renderLogin(locked({ excludedAccounts: [OTHER.id] }), adapter);
    fireEvent.click(await screen.findByRole("button", { name: "Sign out and remove Minh · Other" }));
    const dialog = screen.getByRole("dialog");
    expect(dialog.textContent).toContain(loginMessages.en.removeExcludedBody);
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(signOut).not.toHaveBeenCalled();
    expect(screen.getByLabelText("Switch to Minh · Other")).toBeTruthy();
  });

  it("is offered for every account when the policy cannot be used", async () => {
    const { adapter } = storing([TEST_ACCOUNT, OTHER, THIRD]);
    renderLogin(invalid({ excludedAccounts: [] }), adapter);
    for (const label of ["Lan · Test Workspace", "Minh · Other", "Hoa"]) {
      expect(await screen.findByRole("button", { name: `Sign out and remove ${label}` })).toBeTruthy();
      expect(screen.getByLabelText(`Switch to ${label}`).getAttribute("aria-disabled")).toBe("true");
    }
  });

  it("is not offered when no account is excluded", async () => {
    const { adapter } = storing([TEST_ACCOUNT, OTHER]);
    renderLogin(undefined, adapter);
    await screen.findByLabelText("Switch to Minh · Other");
    expect(screen.queryByRole("button", { name: /Sign out and remove/ })).toBeNull();
    cleanup();
    renderLogin(locked(), storing([TEST_ACCOUNT, OTHER]).adapter);
    await screen.findByLabelText("Switch to Minh · Other");
    expect(screen.queryByRole("button", { name: /Sign out and remove/ })).toBeNull();
  });

  it("is shown in Vietnamese", async () => {
    const { adapter } = storing([OTHER]);
    renderLogin(locked({ excludedAccounts: [OTHER.id] }), adapter, { locale: "vi" });
    const button = await screen.findByRole("button", { name: "Đăng xuất và xóa Minh · Other" });
    expect(button.textContent).toBe(loginMessages.vi.removeExcluded);
  });
});

describe("an organization's pin this version does not enforce", () => {
  it("is said under the preset, in English and Vietnamese", () => {
    renderLogin(locked({ pinNotEnforced: true }));
    expect(screen.getByText(loginMessages.en.presetPinNotEnforced)).toBeTruthy();
    cleanup();
    renderLogin(preset(), undefined, { locale: "vi" });
    expect(screen.queryByText(loginMessages.vi.presetPinNotEnforced)).toBeNull();
    cleanup();
    renderLogin(locked({ pinNotEnforced: true }), undefined, { locale: "vi" });
    expect(screen.getByText(loginMessages.vi.presetPinNotEnforced)).toBeTruthy();
    expect(screen.queryByText(loginMessages.en.presetPinNotEnforced)).toBeNull();
  });
});

describe("a policy that cannot be used", () => {
  it("allows no server and tells the administrator why and where the log is", async () => {
    const switchTo = vi.fn<SignInAdapter["switchTo"]>();
    // The host could not name the accounts (its store did not answer): every one is still off.
    const { adapter } = createFakeAdapter({ listAccounts: async () => [OTHER], switchTo });
    renderLogin(invalid({ excludedAccounts: [] }), adapter);
    const alert = screen.getByRole("alert");
    expect(alert.textContent).toContain("Your organization's Dewee settings can't be used");
    expect(alert.textContent).toContain("Dewee won't connect to any server until your IT admin fixes them. Nothing was signed out.");
    expect(alert.textContent).toContain('For your IT admin: unknown setting "LockSever" (from HKLM\\SOFTWARE\\Policies\\Dewee\\Desktop).');
    expect(alert.textContent).toContain("Details are in C:\\Users\\me\\AppData\\Local\\sh.dewee.desktop\\logs\\desktop.log.");
    expect(screen.queryByRole("button", { name: "Using a self-hosted server?" })).toBeNull();
    expect(screen.queryByText("Continue with company SSO")).toBeNull();
    expect(screen.queryByText("Continue with Dewee")).toBeNull();
    expect(screen.queryByText("Sign-in happens in your browser")).toBeNull();
    const blocked = (await screen.findByLabelText("Switch to Minh · Other")) as HTMLButtonElement;
    expect(blocked.getAttribute("aria-disabled")).toBe("true");
    expect(screen.getByText(loginMessages.en.accountLockedNone)).toBeTruthy();
    fireEvent.click(blocked);
    expect(switchTo).not.toHaveBeenCalled();
  });

  it("tells the administrator why in Vietnamese", () => {
    renderLogin(invalid({ restoreSkipped: "https://other.example" }), undefined, { locale: "vi" });
    const alert = screen.getByRole("alert");
    expect(alert.textContent).toContain(loginMessages.vi.policyInvalidTitle);
    expect(alert.textContent).toContain(loginMessages.vi.policyInvalidBody);
    expect(alert.textContent).toContain(
      'Dành cho quản trị viên IT: unknown setting "LockSever" (từ HKLM\\SOFTWARE\\Policies\\Dewee\\Desktop).',
    );
    expect(alert.textContent).toContain("Xem chi tiết trong C:\\Users\\me\\AppData\\Local\\sh.dewee.desktop\\logs\\desktop.log.");
    expect(screen.queryByText(loginMessages.en.policyInvalidTitle)).toBeNull();
    expect(
      screen.getByText(
        "Bạn đã đăng nhập vào other.example. Không dùng được thiết lập Dewee của tổ chức bạn trên máy tính này, nên tài khoản đó vẫn được giữ lại nhưng chưa được mở.",
      ),
    ).toBeTruthy();
  });

  it("names no log when the host has none", () => {
    renderLogin(invalid({ log: null }));
    expect(screen.getByRole("alert").textContent).not.toContain("Details are in");
  });
});

describe("the account the start did not restore", () => {
  it("says which server was skipped and where to sign in, until a session exists", async () => {
    const fake = createFakeAdapter();
    renderLogin(locked({ restoreSkipped: "https://other.example", excludedAccounts: [OTHER.id] }), fake.adapter);
    const text =
      "You were signed in to other.example, which your organization doesn't allow on this computer. That account is kept, but you need to sign in to chat.corp.example:8443.";
    expect(screen.getByText(text)).toBeTruthy();
    act(() => fake.setSession({ status: "signed-in", account: TEST_ACCOUNT }));
    await waitFor(() => expect(screen.queryByText(text)).toBeNull());
    act(() => fake.setSession({ status: "signed-out" }));
    await waitFor(() => expect(screen.queryByText(text)).toBeNull());
  });

  it("does not name an allowed server when the policy cannot be used", () => {
    renderLogin(invalid({ restoreSkipped: "https://other.example" }));
    expect(
      screen.getByText(
        "You were signed in to other.example. Your organization's Dewee settings on this computer can't be used, so that account is kept but not opened.",
      ),
    ).toBeTruthy();
  });
});

describe("no policy", () => {
  it("shows the normal sign-in choice and no organization note", () => {
    renderLogin(undefined);
    expect(screen.getByText("Continue with Dewee")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Using a self-hosted server?" }).getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByText("Set by your organization")).toBeNull();
    expect(screen.queryByText(loginMessages.en.webPresetExplain)).toBeNull();
  });

  it("says only that the server is not allowed when the host's policy answer was not read", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { adapter } = createFakeAdapter({
      begin: async () => {
        throw new SignInFailure("managed-server");
      },
    });
    renderLogin(undefined, adapter);
    fireEvent.click(screen.getByText("Continue with Dewee"));
    await settle();
    expect(screen.getByText("Your organization doesn't allow this server on this computer.")).toBeTruthy();
    expect(screen.queryByText(loginMessages.en.errManagedServerNone)).toBeNull();
  });

  it("explains on the web that the site sets the server", () => {
    renderLogin(undefined, undefined, { platform: "web" });
    expect(screen.getByText(loginMessages.en.webPresetExplain)).toBeTruthy();
  });
});

describe("a certificate the sign-in refused", () => {
  it.each([
    ["certificate-untrusted", "en"],
    ["certificate-changed", "vi"],
  ] as const)("says why for %s and asks the host to show the certificate", async (reason, locale) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { adapter } = createFakeAdapter({
      begin: async () => {
        throw new SignInFailure(reason);
      },
    });
    const review = vi.fn(async () => "closed" as const);
    const { runtime } = createTestRuntime({ demo: false, locale });
    runtime.managedServer = locked();
    runtime.serverTrust = { review, remove: vi.fn(), list: async () => ({ available: false, off: [], servers: [] }) };
    renderScreen(runtime, <LoginScreen />, "/login", { adapter });
    fireEvent.click(screen.getByText(loginMessages[locale].continue));
    await settle();
    const key = reason === "certificate-untrusted" ? "errCertificateUntrusted" : "errCertificateChanged";
    expect(screen.getByText(loginMessages[locale][key].replace("{host}", CORP.host))).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: loginMessages[locale].reviewCertificate }));
    await settle();
    expect(review).toHaveBeenCalledWith(CORP.origin);
  });
});

describe("a failed account switch", () => {
  const corp: SignedInAccount = { ...OTHER, origin: "https://other.example:8443", where: "other.example:8443" };

  it.each([
    ["the default Dewee Cloud choice", ""],
    ["another typed address", "typed.example"],
  ])("names and reviews the account's server with %s", async (_form, typed) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { adapter } = createFakeAdapter({
      listAccounts: async () => [corp],
      switchTo: async () => {
        throw new SignInFailure("certificate-changed");
      },
    });
    const review = vi.fn(async () => "closed" as const);
    const { runtime } = createTestRuntime({ demo: false });
    runtime.serverTrust = { review, remove: vi.fn(), list: async () => ({ available: false, off: [], servers: [] }) };
    renderScreen(runtime, <LoginScreen />, "/login", { adapter });
    await settle();
    if (typed) {
      fireEvent.click(screen.getByRole("button", { name: "Using a self-hosted server?" }));
      fireEvent.change(screen.getByLabelText("Server address"), { target: { value: typed } });
    }
    fireEvent.click(screen.getByRole("button", { name: /Switch to Minh/ }));
    await settle();
    expect(screen.getByText(loginMessages.en.errCertificateChanged.replace("{host}", "other.example:8443"))).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: loginMessages.en.reviewCertificate }));
    await settle();
    expect(review).toHaveBeenCalledTimes(1);
    expect(review).toHaveBeenCalledWith(corp.origin);
  });
});
