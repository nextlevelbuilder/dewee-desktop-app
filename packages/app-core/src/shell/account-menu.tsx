import type { ThemePref } from "@dewee/core";
import { Avatar, formatShortcut, Icon, Menu, MenuGroup, MenuItem, MenuNote, MenuSeparator } from "@dewee/ui";
import { useCallback } from "react";
import { type NavigateFunction, useNavigate } from "react-router";
import { announceSignOut } from "../features/conversation/verified-key";
import { type SignInAdapter, useSignInAdapter } from "../features/start/sign-in-adapter";
import { useRuntime, useT } from "../runtime";
import { LOAD_TIMEOUT_MS } from "./app-status";
import { ConnectionDot, useConnectionStatus } from "./connection-status";
import { stopDeviceControl, useDeviceControl } from "./device-control";
import { shellMessages } from "./messages";
import { usePwa } from "./pwa";
import { signOut, useClearWorkspaceData, useSession } from "./session";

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
 * - The adapter ends the session; the session observer then runs the session-end routine
 *   and opens the sign-in page, and the sign-out is announced so drafts and unsent text
 *   kept for the account are discarded.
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
  const ended = () => {
    const now = adapter.getSession();
    return now.status === "signed-out" || now.account.id !== leaving.id;
  };
  // The executor calls the adapter right away; a synchronous throw counts as a failure.
  const call = new Promise<void>((done) => done(adapter.signOut(leaving.id, new AbortController().signal)));
  const answer = await new Promise<"answered" | "timeout">((resolve) => {
    const timer = setTimeout(() => resolve("timeout"), timeoutMs);
    // A rejection is checked below like a success: what matters is whether the account is still signed in.
    call.then(
      () => resolve("answered"),
      () => resolve("answered"),
    );
    call.then(
      () => clearTimeout(timer),
      () => clearTimeout(timer),
    );
  });
  if (ended()) {
    useSession.setState({ signingOut: false });
    announceSignOut(leaving);
    return;
  }
  useSession.setState({ signingOut: false, signOutFailed: answer === "timeout" ? "timeout" : "failed" });
  if (answer === "timeout") {
    const late = () => {
      if (ended()) announceSignOut(leaving);
    };
    call.then(late, late);
  }
}

/** The account menu's sign-out, also offered as Retry when it did not happen. */
export function useSignOutAction(): () => void {
  const { adapter } = useSignInAdapter();
  const clearScopedData = useClearWorkspaceData();
  const navigate = useNavigate();
  return useCallback(() => void signOutHere(adapter, clearScopedData, navigate), [adapter, clearScopedData, navigate]);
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
  const signOutNow = useSignOutAction();
  const signingOut = useSession((s) => s.signingOut);
  const { snapshot } = usePwa();
  const canInstall = snapshot.install === "available" || snapshot.install === "ios-manual";
  const connection = useConnectionStatus();

  return (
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
      <MenuItem hint={formatShortcut("?")} onSelect={onShowShortcuts}>
        {t("shortcuts")}
      </MenuItem>
      {canInstall && <MenuItem onSelect={onInstall}>{t("installApp")}</MenuItem>}
      <MenuSeparator />
      {user ? (
        <MenuItem keepFocus busy={signingOut} onSelect={signOutNow}>
          {signingOut ? t("signingOut") : t("signOut")}
        </MenuItem>
      ) : (
        <MenuItem keepFocus onSelect={() => navigate("/login")}>
          {t("signIn")}
        </MenuItem>
      )}
    </Menu>
  );
}
