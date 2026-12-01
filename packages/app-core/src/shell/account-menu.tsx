import type { ThemePref } from "@dewee/core";
import { Avatar, formatShortcut, Icon, Menu, MenuGroup, MenuItem, MenuNote, MenuSeparator } from "@dewee/ui";
import { type NavigateFunction, useNavigate } from "react-router";
import { announceSignOut } from "../features/conversation/verified-key";
import { type SignInAdapter, useSignInAdapter } from "../features/start/sign-in-adapter";
import { useRuntime, useT } from "../runtime";
import { shellMessages } from "./messages";
import { usePwa } from "./pwa";
import { signOut, useClearWorkspaceData, useSession } from "./session";

const THEMES: { value: ThemePref; key: "themeLight" | "themeDark" | "themeSystem" }[] = [
  { value: "light", key: "themeLight" },
  { value: "dark", key: "themeDark" },
  { value: "system", key: "themeSystem" },
];

/**
 * Sign out of this device. With a signed-in adapter, the adapter ends the session; the
 * session observer then runs the session-end routine (stopping device control among the
 * rest) and opens the sign-in page. A sign-out that left the account signed in is reported,
 * never hidden behind a local sign-out. Without an adapter (sign-in is not available in
 * this build) the shell's own session-end routine runs.
 */
async function signOutHere(adapter: SignInAdapter | null, clearScopedData: () => void, navigate: NavigateFunction): Promise<void> {
  const session = adapter?.getSession();
  if (!adapter || session?.status !== "signed-in") {
    signOut(clearScopedData);
    navigate("/login");
    return;
  }
  const leaving = session.account;
  useSession.setState({ signOutFailed: false });
  try {
    await adapter.signOut(leaving.id, new AbortController().signal);
  } catch {
    // Checked below, also after a rejection: what matters is whether the account is still signed in.
  }
  const after = adapter.getSession();
  if (after.status === "signed-in" && after.account.id === leaving.id) {
    useSession.setState({ signOutFailed: true });
    return;
  }
  // Signed out on purpose: what this device kept for the account (drafts, unsent text) goes with it.
  announceSignOut(leaving);
}

/** Account menu from the avatar: identity, language, theme, settings, shortcuts, install, sign out. */
export function AccountMenu({ onShowShortcuts, onInstall }: { onShowShortcuts(): void; onInstall(): void }) {
  const t = useT(shellMessages);
  const navigate = useNavigate();
  const { preferences } = useRuntime();
  const locale = preferences((s) => s.locale);
  const theme = preferences((s) => s.theme);
  const user = useSession((s) => s.user);
  const workspace = useSession((s) => s.workspace);
  const clearScopedData = useClearWorkspaceData();
  const { adapter } = useSignInAdapter();
  const { snapshot } = usePwa();
  const canInstall = snapshot.install === "available" || snapshot.install === "ios-manual";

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
        <MenuItem
          keepFocus
          onSelect={() => {
            void signOutHere(adapter, clearScopedData, navigate);
          }}
        >
          {t("signOut")}
        </MenuItem>
      ) : (
        <MenuItem keepFocus onSelect={() => navigate("/login")}>
          {t("signIn")}
        </MenuItem>
      )}
    </Menu>
  );
}
