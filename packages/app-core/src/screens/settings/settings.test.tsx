// @vitest-environment jsdom
import { createPreferences, memoryStorage, type PreferenceStorage } from "@dewee/core";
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
import type { UpdaterHost, UpdateView } from "../../features/updates/host";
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

  describe("density", () => {
    /** Device storage that records which keys were written. */
    function deviceStorage() {
      const inner = memoryStorage();
      const written: string[] = [];
      const storage: PreferenceStorage = {
        get: (k) => inner.get(k),
        set: (k, v) => {
          written.push(k);
          inner.set(k, v);
        },
      };
      return { storage, written };
    }
    const withPreferences = (storage: PreferenceStorage, locale: "en" | "vi" = "en") => {
      const { runtime } = createTestRuntime({ demo: false, locale });
      return { ...runtime, preferences: createPreferences(storage, locale) };
    };
    const radio = (name: string) => screen.getByRole("radio", { name }) as HTMLInputElement;

    afterEach(() => {
      delete document.documentElement.dataset.density;
    });

    it("defaults to Comfortable and toggles the density on the document", () => {
      const runtime = withPreferences(memoryStorage());
      renderScreen(runtime, <SettingsScreen version="1.2.3" />, "/settings");
      expect(radio("Comfortable").checked).toBe(true);
      expect(radio("Compact").checked).toBe(false);
      expect(document.documentElement.dataset.density).toBe("comfortable");

      fireEvent.click(radio("Compact"));
      expect(runtime.preferences.getState().density).toBe("compact");
      expect(radio("Compact").checked).toBe(true);
      expect(document.documentElement.dataset.density).toBe("compact");

      fireEvent.click(radio("Comfortable"));
      expect(runtime.preferences.getState().density).toBe("comfortable");
      expect(document.documentElement.dataset.density).toBe("comfortable");
    });

    it("keeps the choice across a reload, on this device only, without calling the server", () => {
      const { storage, written } = deviceStorage();
      const first = withPreferences(storage);
      const request = vi.spyOn(first.transport, "request");
      renderScreen(first, <SettingsScreen version="1.2.3" />, "/settings");
      fireEvent.click(radio("Compact"));
      cleanup();
      delete document.documentElement.dataset.density;

      // One device-wide key, not scoped by workspace or account.
      expect(new Set(written)).toEqual(new Set(["dewee.prefs.v1"]));
      expect(request).not.toHaveBeenCalled();

      // A reload reads the same device storage, even after switching workspace.
      useSession.getState().setSession(TEST_USER, { ...TEST_WORKSPACE, id: "other-ws", name: "Other" });
      const reloaded = withPreferences(storage);
      renderScreen(reloaded, <SettingsScreen version="1.2.3" />, "/settings");
      expect(reloaded.preferences.getState().density).toBe("compact");
      expect(radio("Compact").checked).toBe(true);
      expect(document.documentElement.dataset.density).toBe("compact");
    });

    it("falls back to Comfortable when device storage is unavailable", () => {
      const broken: PreferenceStorage = {
        get: () => {
          throw new Error("storage blocked");
        },
        set: () => {
          throw new Error("storage blocked");
        },
      };
      const runtime = withPreferences(broken);
      renderScreen(runtime, <SettingsScreen version="1.2.3" />, "/settings");
      expect(radio("Comfortable").checked).toBe(true);
      fireEvent.click(radio("Compact"));
      expect(document.documentElement.dataset.density).toBe("compact");
    });

    it.each(["light", "dark"] as const)("works in the %s theme with reduced motion on", (theme) => {
      const runtime = withPreferences(memoryStorage());
      runtime.preferences.getState().setTheme(theme);
      runtime.preferences.getState().setReduceMotion(true);
      renderScreen(runtime, <SettingsScreen version="1.2.3" />, "/settings");
      fireEvent.click(radio("Compact"));
      const root = document.documentElement.dataset;
      expect(root).toMatchObject({ density: "compact", theme, motion: "reduce" });
      // Changing the theme keeps the density.
      fireEvent.click(screen.getByLabelText(theme === "dark" ? "Paper" : "Lamplight"));
      expect(root.density).toBe("compact");
    });

    it("is one named radio group that keyboard users can reach, with its hint announced", () => {
      const runtime = withPreferences(memoryStorage());
      renderScreen(runtime, <SettingsScreen version="1.2.3" />, "/settings");
      const group = screen.getByRole("group", { name: "Density" });
      const radios = within(group).getAllByRole("radio") as HTMLInputElement[];
      expect(radios.map((r) => r.value)).toEqual(["comfortable", "compact"]);
      // One native group: the browser gives it a single tab stop and arrow-key selection.
      expect(new Set(radios.map((r) => r.name)).size).toBe(1);
      for (const r of radios) {
        expect(r.disabled).toBe(false);
        expect(r.tabIndex).toBeGreaterThanOrEqual(0);
      }
      radios[1]?.focus();
      expect(document.activeElement).toBe(radios[1]);
      const hint = document.getElementById(group.getAttribute("aria-describedby") ?? "");
      expect(hint?.textContent).toContain("Saved on this device only");
    });

    it("is labelled in Vietnamese", () => {
      const runtime = withPreferences(memoryStorage(), "vi");
      renderScreen(runtime, <SettingsScreen version="1.2.3" />, "/settings");
      const group = screen.getByRole("group", { name: "Mật độ" });
      expect(within(group).getByRole("radio", { name: "Thoải mái" })).toBeTruthy();
      fireEvent.click(within(group).getByRole("radio", { name: "Thu gọn" }));
      expect(runtime.preferences.getState().density).toBe("compact");
    });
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

  describe("in-app updates", () => {
    /** A host whose view the test sets, recording checks and installs. */
    function fakeUpdater(initial: UpdateView, outcome: "restarting" | "unsent-work" | "fail" = "restarting") {
      let view = initial;
      const listeners = new Set<() => void>();
      const calls: string[] = [];
      const updater: UpdaterHost = {
        view: () => view,
        subscribe: (l) => {
          listeners.add(l);
          return () => listeners.delete(l);
        },
        check: () => void calls.push("check"),
        install: async () => {
          calls.push("install");
          if (outcome === "fail") throw new Error("no");
          return outcome;
        },
      };
      const set = (next: UpdateView) => {
        view = next;
        for (const l of listeners) l();
      };
      return { updater, calls, set };
    }

    it("checks on request and offers Restart to update only once a version is ready", async () => {
      const { runtime } = createTestRuntime({ demo: false });
      const { updater, calls, set } = fakeUpdater({ currentVersion: "1.2.3", phase: "up-to-date" });
      renderScreen({ ...runtime, updater }, <SettingsScreen version="1.2.3" />, "/settings");
      expect(screen.getByText("Dewee 1.2.3")).toBeTruthy();
      expect(screen.getByText("You're up to date.")).toBeTruthy();
      expect(screen.queryByText("Restart to update")).toBeNull();
      fireEvent.click(screen.getByText("Check for updates"));
      expect(calls).toEqual(["check"]);
      act(() => set({ currentVersion: "1.2.3", phase: "downloading", version: "1.3.0" }));
      expect(screen.getByText("Downloading Dewee 1.3.0 in the background…")).toBeTruthy();
      expect((screen.getByText("Check for updates") as HTMLButtonElement).disabled).toBe(true);
      act(() => set({ currentVersion: "1.2.3", phase: "ready", version: "1.3.0" }));
      expect(screen.getByText("Dewee 1.3.0 is ready. Restart whenever it suits you.")).toBeTruthy();
      fireEvent.click(screen.getByText("Restart to update"));
      expect(calls).toEqual(["check", "install"]);
      expect(await screen.findByText("Restarting…")).toBeTruthy();
    });

    it("keeps the update ready and explains when unsent work holds the restart", async () => {
      const { runtime } = createTestRuntime({ demo: false });
      const { updater } = fakeUpdater({ currentVersion: "1.2.3", phase: "ready", version: "1.3.0" }, "unsent-work");
      renderScreen({ ...runtime, updater }, <SettingsScreen version="1.2.3" />, "/settings");
      fireEvent.click(screen.getByText("Restart to update"));
      expect(await screen.findByText("Send or discard your unsent work first, then restart to update.")).toBeTruthy();
      expect((screen.getByText("Restart to update") as HTMLButtonElement).disabled).toBe(false);
    });

    it("says why updates are not offered, in Vietnamese too", () => {
      const { runtime } = createTestRuntime({ demo: false, locale: "vi" });
      const { updater } = fakeUpdater({ currentVersion: "1.2.3", phase: "unavailable", reason: "manual-install" });
      renderScreen({ ...runtime, updater }, <SettingsScreen version="1.2.3" />, "/settings");
      expect(screen.getByText(/qua trình quản lý gói/)).toBeTruthy();
      expect(screen.queryByText("Kiểm tra cập nhật")).toBeNull();
    });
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
    expect(within(screen.getByRole("dialog")).getByText(/This device has 1 unsent message and 1 draft\./)).toBeTruthy();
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
