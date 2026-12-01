import type { FeatureId } from "@dewee/core";
import { DemoBadge, formatShortcut, Icon, Kbd, logoUrl, matchesShortcut, StateNotice } from "@dewee/ui";
import { type ReactNode, Suspense, useCallback, useEffect, useState } from "react";
import { Link, NavLink, useLocation } from "react-router";
import { useAvailability, useConnectionState, useRuntime, useT } from "../runtime";
import { AccountMenu } from "./account-menu";
import { useAppStatus } from "./app-status";
import { CommandPalette } from "./command-palette";
import { shellMessages } from "./messages";
import { MiniAppDock } from "./mini-app-dock";
import { COMPACT_ITEMS, type NavEntry, type NavItem, navEntries, RAIL_ITEMS, SETTINGS_ITEM } from "./nav";
import { IosInstallHelp, PwaPrompts, useInstallAction } from "./pwa-prompts";
import { useSession } from "./session";
import { isTypingTarget, ShortcutHelp } from "./shortcut-help";
import { PageFallback, ShellSkeleton, SystemBanners } from "./system-states";
import { WorkspaceMenu } from "./workspace-menu";

export { PageFallback } from "./system-states";

type Tone = "ok" | "warn" | "bad" | "neutral";

function ConnectionIndicator() {
  const t = useT(shellMessages);
  const { transport } = useRuntime();
  const state = useConnectionState();
  const degraded = useAppStatus((s) => Object.keys(s.degraded).length > 0);
  // The fixture transport never connects to anything; it must not look connected.
  const [label, tone]: [string, Tone] =
    transport.kind === "fixture"
      ? [t("demoConnection"), "neutral"]
      : state === "connected"
        ? degraded
          ? [t("degradedIndicator"), "warn"]
          : [t("connected"), "ok"]
        : state === "connecting"
          ? [t("connecting"), "warn"]
          : state === "reconnecting"
            ? [t("reconnecting"), "warn"]
            : state === "offline"
              ? [t("offline"), "bad"]
              : [t("signedOut"), "neutral"];
  const dot = { ok: undefined, warn: "var(--warning)", bad: "var(--danger)", neutral: "var(--ink-3)" }[tone];
  return (
    <span className="row small muted" style={{ gap: 6 }} role="status">
      <span className="live" aria-hidden="true" style={dot ? { background: dot } : undefined} />
      <span className="conn-label">{label}</span>
    </span>
  );
}

function useNav(items: readonly NavItem[]): NavEntry[] {
  const { capabilities } = useRuntime();
  return navEntries(items, (f: FeatureId) => capabilities.get(f));
}

function NavItemLink({ item, showLabelAsTitle }: { item: NavEntry; showLabelAsTitle?: boolean }) {
  const t = useT(shellMessages);
  const inboxCount = useSession((s) => s.inboxCount);
  const page = t(item.label);
  const unread = item.label === "inbox" && inboxCount > 0;
  const label = item.off ? t("offInBuild", { page }) : unread ? t("inboxUnread", { count: inboxCount }) : page;
  return (
    <NavLink
      to={item.to}
      end={item.to === "/"}
      aria-label={label}
      title={showLabelAsTitle ? label : undefined}
      className={({ isActive }) => ["ri", isActive ? "on" : "", item.off ? "off" : ""].filter(Boolean).join(" ")}
    >
      {({ isActive }) => (
        <>
          <Icon name={item.icon} />
          {/* Count is in the link's accessible name; the visual badge hides on the active page. */}
          {unread && !isActive && (
            <span className="count" aria-hidden="true">
              {inboxCount > 99 ? "99+" : inboxCount}
            </span>
          )}
          {item.off && <span className="off-mark" aria-hidden="true" />}
        </>
      )}
    </NavLink>
  );
}

function Topbar({ onOpenPalette, onShowShortcuts, onInstall }: { onOpenPalette(): void; onShowShortcuts(): void; onInstall(): void }) {
  const t = useT(shellMessages);
  const { demo } = useRuntime();
  const inboxCount = useSession((s) => s.inboxCount);
  const inboxAvailable = useAvailability("inbox") !== "gated";
  return (
    <header className="topbar">
      <Link className="brand" to="/" aria-label={t("brandHome")}>
        <img src={logoUrl} alt="" />
        <b>dewee</b>
      </Link>
      <WorkspaceMenu />
      {demo && <DemoBadge label={t("demo")} title={t("demoTitle")} />}
      <button type="button" className="searchbox" onClick={onOpenPalette} style={{ cursor: "text" }}>
        <Icon name="search" size={14} strokeWidth={2} />
        <span className="grow" style={{ textAlign: "left" }}>
          {t("search")}
        </span>
        <Kbd>{formatShortcut("Mod+K")}</Kbd>
      </button>
      <ConnectionIndicator />
      {inboxAvailable && (
        <Link
          to="/inbox"
          className="ri bell"
          aria-label={inboxCount > 0 ? t("notificationsUnread", { count: inboxCount }) : t("notifications")}
          style={{ width: 36, height: 36 }}
        >
          <Icon name="bell" size={18} />
        </Link>
      )}
      <AccountMenu onShowShortcuts={onShowShortcuts} onInstall={onInstall} />
    </header>
  );
}

function Rail() {
  const t = useT(shellMessages);
  const items = useNav(RAIL_ITEMS);
  const settings = useNav([SETTINGS_ITEM])[0];
  return (
    <nav aria-label={t("railNav")} className="rail">
      {items.map((item) => (
        <NavItemLink key={item.to} item={item} showLabelAsTitle />
      ))}
      <span style={{ flex: 1 }} />
      {settings && <NavItemLink item={settings} showLabelAsTitle />}
      <span className="foot" aria-hidden="true" />
    </nav>
  );
}

function BottomNav() {
  const t = useT(shellMessages);
  const items = useNav(COMPACT_ITEMS);
  return (
    <nav aria-label={t("bottomNav")} className="bottomnav">
      {items.map((item) => (
        <NavItemLink key={item.to} item={item} />
      ))}
    </nav>
  );
}

/** Rendered instead of a screen whose feature is unavailable, with the honest reason. */
export function Unavailable({ dark, reason = "server" }: { dark?: boolean; reason?: "server" | "signed-out" }) {
  const t = useT(shellMessages);
  const [title, body] = dark
    ? [t("darkTitle"), t("darkBody")]
    : reason === "signed-out"
      ? [t("signedOutTitle"), t("signedOutBody")]
      : [t("unavailableTitle"), t("unavailableBody")];
  return (
    <div className="main" style={{ padding: 28 }}>
      <StateNotice
        tone={dark ? "warn" : "neutral"}
        title={title}
        body={body}
        action={
          <Link className="btn" to="/">
            {t("backHome")}
          </Link>
        }
      />
    </div>
  );
}

export function AppShell({ children }: { children: ReactNode }) {
  const t = useT(shellMessages);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  const [iosHelpOpen, setIosHelpOpen] = useState(false);
  const location = useLocation();
  const switchingTo = useSession((s) => s.switchingTo);
  const workspaceId = useSession((s) => s.workspace?.id ?? "none");
  const showShortcuts = useCallback(() => setHelpOpen(true), []);
  const install = useInstallAction(() => setIosHelpOpen(true));

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (matchesShortcut(e, "Mod+K")) {
        e.preventDefault();
        setHelpOpen(false);
        setPaletteOpen((o) => !o);
      } else if (matchesShortcut(e, "?") && !isTypingTarget(e.target) && !e.defaultPrevented) {
        e.preventDefault();
        setPaletteOpen(false);
        setHelpOpen(true);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  // biome-ignore lint/correctness/useExhaustiveDependencies: close the palette whenever the route changes
  useEffect(() => setPaletteOpen(false), [location.pathname]);

  // Never show the previous workspace's content while switching.
  if (switchingTo) return <ShellSkeleton label={t("switchingTo", { name: switchingTo.name })} />;

  return (
    <div className="shell">
      <Topbar onOpenPalette={() => setPaletteOpen(true)} onShowShortcuts={showShortcuts} onInstall={install} />
      <div className="body">
        <Rail />
        <div className="shell-main">
          <SystemBanners />
          <Suspense key={workspaceId} fallback={<PageFallback />}>
            {children}
          </Suspense>
        </div>
        <MiniAppDock />
      </div>
      <BottomNav />
      <CommandPalette open={paletteOpen} onClose={() => setPaletteOpen(false)} onShowShortcuts={showShortcuts} />
      <ShortcutHelp open={helpOpen} onClose={() => setHelpOpen(false)} />
      <IosInstallHelp open={iosHelpOpen} onClose={() => setIosHelpOpen(false)} />
      <PwaPrompts onInstall={install} />
    </div>
  );
}
