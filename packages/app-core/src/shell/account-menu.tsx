import type { ThemePref } from "@dewee/core";
import { Avatar, formatShortcut, Icon, Menu, MenuGroup, MenuItem, MenuNote, MenuSeparator } from "@dewee/ui";
import { useNavigate } from "react-router";
import { useRuntime, useT } from "../runtime";
import { shellMessages } from "./messages";
import { usePwa } from "./pwa";
import { signOut, useClearWorkspaceData, useSession } from "./session";

const THEMES: { value: ThemePref; key: "themeLight" | "themeDark" | "themeSystem" }[] = [
  { value: "light", key: "themeLight" },
  { value: "dark", key: "themeDark" },
  { value: "system", key: "themeSystem" },
];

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
            signOut(clearScopedData);
            navigate("/login");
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
