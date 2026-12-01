import { Chip, DemoBadge, StateNotice } from "@dewee/ui";
import type { ReactNode } from "react";
import { NavLink } from "react-router";
import { useRuntime, useT } from "../../runtime";
import { shellMessages } from "../../shell/messages";
import { sharingMessages } from "./messages";
import "./sharing.css";

/** Visible reason shown once per screen; disabled controls point to it with aria-describedby. */
export function OffNotice({ id, title, body }: { id: string; title?: string; body?: string }) {
  const t = useT(sharingMessages);
  return (
    <div className="card pad col" id={id} role="note" style={{ gap: 6 }}>
      <div className="row wrap">
        <Chip tone="warn">{title ?? t("offInBuild")}</Chip>
      </div>
      <div className="s13 sub">{body ?? t("offInBuildBody")}</div>
    </div>
  );
}

const NAV = [
  { to: "/settings", key: "navAccount" },
  { to: "/members", key: "navMembers" },
  { to: "/shared", key: "navApprovals" },
  { to: "/usage", key: "navUsage" },
  { to: "/audit", key: "navAudit" },
  { to: "/partners/invite", key: "navPartners" },
  { to: "/plugins", key: "navConnectors" },
] as const;

/** Local copy of the workspace settings side nav drawn on the admin boards. */
export function SettingsLayout({ children }: { children: ReactNode }) {
  const t = useT(sharingMessages);
  return (
    <div className="main">
      <div className="sh-settings">
        <nav className="side sh-settings-nav" aria-label={t("settingsNav")}>
          <div className="eyebrow" style={{ padding: "0 10px 10px" }}>
            {t("workspace")}
          </div>
          {NAV.map((item) => (
            <NavLink key={item.to} to={item.to} end className={({ isActive }) => (isActive ? "list-i on" : "list-i")}>
              {t(item.key)}
            </NavLink>
          ))}
        </nav>
        {children}
      </div>
    </div>
  );
}

/**
 * Reference copy of a trusted native prompt. On desktop it is labelled as a preview of
 * the separate trusted window with every control disabled; on web it is replaced by an explanation.
 */
export function TrustedPreview({ label, children }: { label: string; children: ReactNode }) {
  const t = useT(sharingMessages);
  const { platform } = useRuntime();
  if (platform === "web") return <StateNotice title={t("trustedWebTitle")} body={t("trustedWebBody")} />;
  return (
    <section className="col" aria-label={label} style={{ gap: 10 }}>
      <div className="sh-preview-label">
        <Chip tone="neutral">{t("preview")}</Chip>
        <span className="small sub">{t("trustedWindow")}</span>
      </div>
      <div>{children}</div>
      <div className="small muted">{t("trustedWindowNote")}</div>
    </section>
  );
}

/** Platform-aware glyph for the stop shortcut (Cmd+Shift+. or Ctrl+Shift+.). */
export function stopKeys(): string {
  return typeof navigator !== "undefined" && navigator.platform.toLowerCase().includes("mac") ? "⌘⇧." : "Ctrl+Shift+.";
}

/** DEMO DATA marker in the current language. */
export function LocalDemoBadge() {
  const t = useT(shellMessages);
  return <DemoBadge label={t("demo")} title={t("demoTitle")} />;
}
