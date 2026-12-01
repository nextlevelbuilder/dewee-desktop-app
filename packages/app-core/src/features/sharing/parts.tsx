import { Button, Chip, DemoBadge, StateNotice } from "@dewee/ui";
import type { ComponentProps, ReactNode } from "react";
import { NavLink } from "react-router";
import { useRuntime, useT } from "../../runtime";
import { shellMessages } from "../../shell/messages";
import { sharingMessages } from "./messages";
import "./sharing.css";

/** Dimmed look for a control that is unavailable but still reachable. */
export const OFF_STYLE = { opacity: 0.55, cursor: "not-allowed" } as const;

type ButtonProps = ComponentProps<typeof Button>;

/**
 * A button that can be unavailable for a stated reason (the repo's off-control rule, as
 * in the apps lane's OffButton, with the props this lane needs). While `off`, it stays
 * focusable with aria-disabled="true", points at the visible reason with
 * aria-describedby, looks dimmed, and its click does nothing; preventing the click also
 * stops a submit button from submitting its form, including implicit Enter submission.
 * Native `disabled` stays available for validation-only states with no reason to give.
 */
export function ReasonButton({ off, reasonId, onClick, style, ...rest }: ButtonProps & { off: boolean; reasonId: string }) {
  return (
    <Button
      {...rest}
      aria-disabled={off ? "true" : undefined}
      aria-describedby={off ? reasonId : rest["aria-describedby"]}
      style={off ? { ...style, ...OFF_STYLE } : style}
      onClick={(e) => {
        if (off) {
          e.preventDefault();
          return;
        }
        onClick?.(e);
      }}
    />
  );
}

/** Visible reason shown once per screen; unavailable controls point to it with aria-describedby. */
export function OffNotice({ id, title, body }: { id: string; title?: string; body?: string }) {
  const t = useT(sharingMessages);
  return (
    <div className="card pad col" id={id} role="note" style={{ gap: 6 }}>
      <div className="row wrap">
        <Chip tone="warn">{title ?? t("offNoticeTitle")}</Chip>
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
 * Reference copy of a trusted native surface, drawn as a dashed specimen whose header is
 * the preview marker (never the brand line of the real window). Disabled controls inside
 * point at `noteId` with aria-describedby. On web the specimen is replaced by an
 * explanation, because a browser tab cannot show the trusted window at all; pass
 * `hideOnWeb` to the second preview on a screen so web shows that explanation once.
 */
export function TrustedPreview({
  label,
  noteId,
  hideOnWeb = false,
  children,
}: {
  label: string;
  noteId: string;
  hideOnWeb?: boolean;
  children: ReactNode;
}) {
  const t = useT(sharingMessages);
  const { platform } = useRuntime();
  if (platform === "web") return hideOnWeb ? null : <StateNotice title={t("trustedWebTitle")} body={t("trustedWebBody")} />;
  return (
    <section className="col" aria-label={label} style={{ gap: 8 }}>
      <div className="card col sh-specimen">
        <div className="sh-preview-label small">
          <Chip tone="warn">{t("previewMarker")}</Chip>
          <span className="sub">{t("trustedWindow")}</span>
        </div>
        {children}
      </div>
      <div id={noteId} className="small muted">
        {t("trustedWindowNote")}
      </div>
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
