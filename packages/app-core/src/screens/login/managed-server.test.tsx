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
const FACTS = { restoreSkipped: null, excludedAccounts: [] as string[], log: null };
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
    const selfHosted = screen.getByLabelText(/Self-hosted/) as HTMLInputElement;
    expect(selfHosted.checked).toBe(true);
    expect((screen.getByLabelText("Server address") as HTMLInputElement).value).toBe("chat.corp.example:8443");
    fireEvent.click(screen.getByLabelText(/Dewee Cloud/));
    expect((screen.getByLabelText(/Dewee Cloud/) as HTMLInputElement).checked).toBe(true);
  });

  it("selects Dewee Cloud when the preset is this build's Dewee Cloud", () => {
    const host = new URL(DEWEE_CLOUD_ORIGIN).host;
    renderLogin(preset({ origin: DEWEE_CLOUD_ORIGIN, host, cloud: true }));
    expect((screen.getByLabelText(/Dewee Cloud/) as HTMLInputElement).checked).toBe(true);
    expect(screen.queryByLabelText("Server address")).toBeNull();
  });
});

describe("a locked preset", () => {
  it("offers only the organization's server and signs in there", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const begin = vi.fn<SignInAdapter["begin"]>(() => new Promise(() => {}));
    const { adapter } = createFakeAdapter({ begin });
    renderLogin(locked(), adapter);
    expect(screen.queryAllByRole("radio")).toEqual([]);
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
  /** An adapter whose stored list drops an account once its sign-out succeeds. */
  function storing(accounts: SignedInAccount[], signOut?: SignInAdapter["signOut"]) {
    let stored = accounts;
    const out = vi.fn<SignInAdapter["signOut"]>(
      signOut ??
        (async (id) => {
          stored = stored.filter((a) => a.id !== id);
        }),
    );
    const fake = createFakeAdapter({ listAccounts: async () => stored, signOut: out });
    return { ...fake, signOut: out };
  }

  async function remove(label: string) {
    fireEvent.click(await screen.findByRole("button", { name: `Sign out and remove ${label}` }));
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Sign out" }));
  }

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

  it("says so when the account is still stored, and keeps it listed", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { adapter } = storing([OTHER], async () => {
        throw new SignInFailure("secure-store");
      });
      renderLogin(locked({ excludedAccounts: [OTHER.id] }), adapter);
      await remove("Minh · Other");
      expect((await screen.findByRole("alert")).textContent).toBe("Couldn't remove Minh · Other. It's still on this device; try again.");
      expect(screen.getByLabelText("Switch to Minh · Other")).toBeTruthy();
    } finally {
      warn.mockRestore();
    }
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
    const { adapter } = storing([OTHER]);
    renderLogin(invalid({ excludedAccounts: [] }), adapter);
    expect(await screen.findByRole("button", { name: "Sign out and remove Minh · Other" })).toBeTruthy();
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
    expect(screen.queryAllByRole("radio")).toEqual([]);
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
  it("shows the normal server choice and no organization note", () => {
    renderLogin(undefined);
    expect(screen.getAllByRole("radio")).toHaveLength(2);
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
