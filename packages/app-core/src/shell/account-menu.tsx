import type { ThemePref } from "@dewee/core";
import { Avatar, formatShortcut, Icon, Menu, MenuGroup, MenuItem, MenuNote, MenuSeparator } from "@dewee/ui";
import { type ReactNode, useCallback } from "react";
import { type NavigateFunction, useNavigate } from "react-router";
// Loaded with the shell so that signing out discards waiting agent requests, seen or not.
import "../features/agents/admin";
import { useSignOutConfirm } from "../features/conversation/sign-out-confirm";
import { discardIfSignedOut, signOutAccount } from "../features/conversation/verified-key";
import { type SignInAdapter, useSignInAdapter } from "../features/start/sign-in-adapter";
import { useRuntime, useT } from "../runtime";
import { LOAD_TIMEOUT_MS } from "./app-status";
import { ConnectionDot, useConnectionStatus } from "./connection-status";
import { stopDeviceControl, useDeviceControl } from "./device-control";
import { shellMessages } from "./messages";
import { usePwa } from "./pwa";
import { signOut, useClearWorkspaceData, useSession } from "./session";
import { GLOBAL_SHORTCUTS } from "./shortcut-registry";

const THEMES: { value: ThemePref; key: "themeLight" | "themeDark" | "themeSystem" }[] = [
  { value: "light", key: "themeLight" },
  { value: "dark", key: "themeDark" },
  { value: "system", key: "themeSystem" },
];

/** How long sign-out waits for the sign-in adapter before saying it did not finish. */
export const SIGN_OUT_TIMEOUT_MS = LOAD_TIMEOUT_MS;

/**
 * Sign out of this device.
 *
 * With a signed-in adapter:
 * - Device control is stopped first, before waiting on the adapter, so a sign-out that
 *   hangs or fails never leaves an agent controlling the device.
 * - The adapter ends the session through the shared `signOutAccount` (as Settings does);
 *   the session observer then runs the session-end routine and opens the sign-in page, and
 *   the drafts and unsent messages kept for the account are discarded.
 * - The wait is bounded. A sign-out that left the account signed in, by failing or not
 *   answering in time, is reported with Retry, never hidden behind a local sign-out. One
 *   that finishes after the time limit still discards the account's drafts.
 * - While it runs, another request does nothing.
 *
 * Without an adapter (sign-in is not available in this build) the shell's own session-end
 * routine runs.
 */
export async function signOutHere(
  adapter: SignInAdapter | null,
  clearScopedData: () => void,
  navigate: NavigateFunction,
  timeoutMs: number = SIGN_OUT_TIMEOUT_MS,
): Promise<void> {
  if (useSession.getState().signingOut) return;
  const session = adapter?.getSession();
  if (!adapter || session?.status !== "signed-in") {
    signOut(clearScopedData);
    navigate("/login");
    return;
  }
  const leaving = session.account;
  if (useDeviceControl.getState().session) void stopDeviceControl();
  useSession.setState({ signingOut: true, signOutFailed: null });
  // The shared sign-out: it discards the account's drafts and unsent messages once the
  // adapter has answered and the account is no longer signed in, also after the time limit.
  const call = signOutAccount(adapter, leaving);
  const answer = await new Promise<"signed-out" | "still-signed-in" | "timeout">((resolve) => {
    const timer = setTimeout(() => resolve("timeout"), timeoutMs);
    call.then(
      (ended) => {
        clearTimeout(timer);
        resolve(ended ? "signed-out" : "still-signed-in");
      },
      () => {
        clearTimeout(timer);
        resolve("still-signed-in");
      },
    );
  });
  // Out of time, but the session may already have ended: settle that the same way.
  const ended = answer === "signed-out" || (answer === "timeout" && (await discardIfSignedOut(adapter, leaving)));
  if (ended) {
    useSession.setState({ signingOut: false });
    return;
  }
  useSession.setState({ signingOut: false, signOutFailed: answer === "timeout" ? "timeout" : "failed" });
}

const signingOutNow = () => useSession.getState().signingOut;

/**
 * The account menu's sign-out, also offered as Try again when it did not happen. With
 * unsent messages, drafts or attached files for the account it asks first, with the same confirmation as
 * Settings (`useSignOutConfirm`); render `dialog` next to the control. While a sign-out
 * runs, another request does nothing.
 */
export function useSignOutAction(): { request(): void; dialog: ReactNode } {
  const { adapter } = useSignInAdapter();
  const clearScopedData = useClearWorkspaceData();
  const navigate = useNavigate();
  const signOutNow = useCallback(() => void signOutHere(adapter, clearScopedData, navigate), [adapter, clearScopedData, navigate]);
  return useSignOutConfirm(adapter, signOutNow, signingOutNow, accountMenuTrigger);
}

/** The avatar button that opens the account menu: focus returns there after Cancel. */
function accountMenuTrigger(): HTMLElement | null {
  return document.querySelector<HTMLElement>("button.av-btn");
}

/** Account menu from the avatar: identity and connection status, language, theme, settings, shortcuts, install, sign out. */
export function AccountMenu({ onShowShortcuts, onInstall }: { onShowShortcuts(): void; onInstall(): void }) {
  const t = useT(shellMessages);
  const navigate = useNavigate();
  const { preferences } = useRuntime();
  const locale = preferences((s) => s.locale);
  const theme = preferences((s) => s.theme);
  const user = useSession((s) => s.user);
  const workspace = useSession((s) => s.workspace);
  const signOutAction = useSignOutAction();
  const signingOut = useSession((s) => s.signingOut);
  const { snapshot } = usePwa();
  const canInstall = snapshot.install === "available" || snapshot.install === "ios-manual";
  const connection = useConnectionStatus();

  return (
    <>
      <Menu
        label={t("accountMenu")}
        align="end"
        triggerClassName={user ? "av-btn" : "ri av-btn"}
        triggerLabel={user ? `${t("accountMenu")}: ${t("signedIn", { name: user.name })}` : `${t("accountMenu")}: ${t("notSignedIn")}`}
        trigger={user ? <Avatar name={user.name} /> : <Icon name="user" size={18} />}
      >
        <MenuNote>
          {user ? (
            <>
              <b>{user.name}</b>
              {workspace && <span>{workspace.name}</span>}
            </>
          ) : (
            <b>{t("notSignedIn")}</b>
          )}
          {/* The top bar shows only the dot below 1024px; here the status keeps its label. */}
          <span className="row" style={{ gap: 6 }}>
            <ConnectionDot tone={connection.tone} />
            {connection.label}
          </span>
        </MenuNote>
        <MenuSeparator />
        <MenuGroup label={t("language")}>
          <MenuItem checked={locale === "en"} onSelect={() => preferences.getState().setLocale("en")}>
            <span lang="en">{t("languageEn")}</span>
          </MenuItem>
          <MenuItem checked={locale === "vi"} onSelect={() => preferences.getState().setLocale("vi")}>
            <span lang="vi">{t("languageVi")}</span>
          </MenuItem>
        </MenuGroup>
        <MenuGroup label={t("theme")}>
          {THEMES.map((th) => (
            <MenuItem key={th.value} checked={theme === th.value} onSelect={() => preferences.getState().setTheme(th.value)}>
              {t(th.key)}
            </MenuItem>
          ))}
        </MenuGroup>
        <MenuSeparator />
        <MenuItem keepFocus onSelect={() => navigate("/settings")}>
          {t("settings")}
        </MenuItem>
        <MenuItem hint={formatShortcut(GLOBAL_SHORTCUTS.help.keys)} onSelect={onShowShortcuts}>
          {t("shortcuts")}
        </MenuItem>
        {canInstall && <MenuItem onSelect={onInstall}>{t("installApp")}</MenuItem>}
        <MenuSeparator />
        {user ? (
          <MenuItem keepFocus busy={signingOut} onSelect={signOutAction.request}>
            {signingOut ? t("signingOut") : t("signOut")}
          </MenuItem>
        ) : (
          <MenuItem keepFocus onSelect={() => navigate("/login")}>
            {t("signIn")}
          </MenuItem>
        )}
      </Menu>
      {signOutAction.dialog}
    </>
  );
}
