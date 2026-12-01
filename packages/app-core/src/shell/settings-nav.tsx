import type { ReactNode } from "react";
import { NavLink } from "react-router";
import { useT } from "../runtime";
import { shellMessages } from "./messages";
import { SETTINGS_SECTIONS } from "./nav";

/** Workspace settings side navigation, shared by every settings page. */
export function SettingsNav() {
  const t = useT(shellMessages);
  return (
    <nav className="side settings-nav" aria-label={t("settingsNav")}>
      <div className="eyebrow" style={{ padding: "0 10px 10px" }}>
        {t("settingsEyebrow")}
      </div>
      {SETTINGS_SECTIONS.map((item) => (
        <NavLink key={item.to} to={item.to} end className={({ isActive }) => (isActive ? "list-i on" : "list-i")}>
          {t(item.label)}
        </NavLink>
      ))}
    </nav>
  );
}

/**
 * Settings page frame: the side navigation (a scrolling strip below 768px) next to the
 * page body. Screens render their content as children and keep their own `<main>`-free
 * markup inside; this component provides the scroll container.
 */
export function SettingsLayout({ children }: { children: ReactNode }) {
  return (
    <div className="main">
      <div className="settings-layout">
        <SettingsNav />
        <div className="settings-body">{children}</div>
      </div>
    </div>
  );
}
