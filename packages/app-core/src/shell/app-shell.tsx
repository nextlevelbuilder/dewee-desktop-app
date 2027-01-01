import type { FeatureId, GateReason } from "@dewee/core";
import { ariaKeyShortcut, DemoBadge, formatShortcut, Icon, Kbd, logoUrl, StateNotice } from "@dewee/ui";
import { type ReactNode, type RefObject, Suspense, useCallback, useEffect, useRef, useState } from "react";
import { Link, useLocation, useMatches } from "react-router";
import { useHostSignIn } from "../features/start/sign-in-adapter";
import { useCertificateWarning } from "../features/start/use-certificate-warning";
import type { ScreenId } from "../routes";
import { useAvailability, useCapabilityRevision, useRuntime, useT } from "../runtime";
import { AccountMenu } from "./account-menu";
import { CommandPalette } from "./command-palette";
import { ConnectionDot, useConnectionStatus } from "./connection-status";
import { StopBarSlot } from "./device-control";
import { useDockPersistence } from "./dock-persistence";
import { shellMessages } from "./messages";
import { MiniAppDock } from "./mini-app-dock";
import {
  activeNavTarget,
  COMPACT_ITEMS,
  type NavEntry,
  type NavItem,
  navEntries,
  RAIL_ITEMS,
  SETTINGS_ITEM,
  shellThemeFor,
  showsDock,
} from "./nav";
import { useNavigationShortcuts } from "./navigation-shortcuts";
import { NoWorkspaceNotice } from "./no-workspace-notice";
import { IosInstallHelp, PwaPrompts, useInstallAction } from "./pwa-prompts";
import { useSession } from "./session";
import { ShortcutHelp } from "./shortcut-help";
import { bindingMatches, GLOBAL_SHORTCUTS } from "./shortcut-registry";
import { PageFallback, ShellSkeleton, SystemBanners } from "./system-states";
import { WorkspaceMenu } from "./workspace-menu";

export { PageFallback } from "./system-states";

/**
 * Connection status in the top bar. Below 1024px only the dot shows here; the account
 * menu repeats the label, so the status never relies on colour alone.
 */
function ConnectionIndicator() {
  const { label, tone } = useConnectionStatus();
  return (
    <span className="row small muted" style={{ gap: 6 }} role="status" title={label}>
      <ConnectionDot tone={tone} />
      <span className="conn-label">{label}</span>
    </span>
  );
}

function useNav(items: readonly NavItem[]): NavEntry[] {
  const { capabilities } = useRuntime();
  // Renders again when the server's capability read changes the map.
  useCapabilityRevision();
  return navEntries(
    items,
    (f: FeatureId) => capabilities.get(f),
    (f: FeatureId) => capabilities.reason?.(f),
  );
}

/** Rail and bottom-bar link; `current` comes from the section map, so sub-pages keep their item lit. */
function NavItemLink({ item, current, showLabelAsTitle }: { item: NavEntry; current: boolean; showLabelAsTitle?: boolean }) {
  const t = useT(shellMessages);
  const inboxCount = useSession((s) => s.inboxCount);
  const page = t(item.label);
  const unread = item.label === "inbox" && inboxCount > 0;
  const label = item.off
    ? t("offInBuild", { page })
    : item.signInAgain
      ? t("signInAgainNav", { page })
      : unread
        ? t("inboxUnread", { count: inboxCount })
        : page;
  return (
    <Link
      to={item.to}
      aria-label={label}
      aria-current={current ? "page" : undefined}
      // An entry carrying a status always names it in its tooltip, in the bottom bar too.
      title={showLabelAsTitle || item.off || item.signInAgain ? label : undefined}
      className={["ri", current ? "on" : "", item.off ? "off" : "", item.signInAgain ? "reauth" : ""].filter(Boolean).join(" ")}
    >
      <Icon name={item.icon} />
      {/* Count is in the link's accessible name; the visual badge hides on the current page. */}
      {unread && !current && (
        <span className="count" aria-hidden="true">
          {inboxCount > 99 ? "99+" : inboxCount}
        </span>
      )}
      {item.off && <span className="off-mark" aria-hidden="true" />}
      {/* A lock, not the off ring: this sign-in lacks access, the build has not switched it off. */}
      {item.signInAgain && (
        <span className="reauth-mark" aria-hidden="true">
          <Icon name="lock" size={10} strokeWidth={2.4} />
        </span>
      )}
    </Link>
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
      {/* The only part of the top bar that shrinks: a long workspace name truncates. */}
      <div className="topbar-ws">
        <WorkspaceMenu />
      </div>
      {demo && <DemoBadge label={t("demo")} title={t("demoTitle")} />}
      <button
        type="button"
        className="searchbox"
        onClick={onOpenPalette}
        aria-keyshortcuts={ariaKeyShortcut(GLOBAL_SHORTCUTS.palette.keys)}
        style={{ cursor: "text" }}
      >
        <Icon name="search" size={14} strokeWidth={2} />
        <span className="grow" style={{ textAlign: "left" }}>
          {t("search")}
        </span>
        <Kbd>{formatShortcut(GLOBAL_SHORTCUTS.palette.keys)}</Kbd>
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
  const { pathname } = useLocation();
  const items = useNav(RAIL_ITEMS);
  const settings = useNav([SETTINGS_ITEM])[0];
  const current = activeNavTarget(settings ? [...items, settings] : items, pathname);
  return (
    <nav aria-label={t("railNav")} className="rail">
      {items.map((item) => (
        <NavItemLink key={item.to} item={item} current={item.to === current} showLabelAsTitle />
      ))}
      <span style={{ flex: 1 }} />
      {settings && <NavItemLink item={settings} current={settings.to === current} showLabelAsTitle />}
      <span className="foot" aria-hidden="true" />
    </nav>
  );
}

function BottomNav() {
  const t = useT(shellMessages);
  const { pathname } = useLocation();
  const items = useNav(COMPACT_ITEMS);
  const current = activeNavTarget(items, pathname);
  return (
    <nav aria-label={t("bottomNav")} className="bottomnav">
      {items.map((item) => (
        <NavItemLink key={item.to} item={item} current={item.to === current} />
      ))}
    </nav>
  );
}

/** The screen a matched route declares in its `handle`, for chrome decisions such as the dock. */
function useCurrentScreen(): ScreenId | undefined {
  const matches = useMatches();
  for (let i = matches.length - 1; i >= 0; i--) {
    const screen = screenOf(matches[i]?.handle);
    if (screen) return screen;
  }
  return undefined;
}

export interface ScreenHandle {
  screen: ScreenId;
}

function screenOf(handle: unknown): ScreenId | undefined {
  if (!handle || typeof handle !== "object" || !("screen" in handle)) return undefined;
  return typeof handle.screen === "string" ? (handle as ScreenHandle).screen : undefined;
}

/** Rendered instead of a screen whose feature is unavailable, with the honest reason. */
/**
 * Why a feature is not shown. `signed-out` is a build that cannot sign in yet; `server` (or
 * `unsupported`) a server that does not offer it; the rest come from the server's capability
 * read. A failed read offers to read it again; a sign-in that does not cover the feature
 * offers to sign in again.
 */
export type UnavailableReason = "server" | Exclude<GateReason, "pending">;

const UNAVAILABLE_TEXT = {
  server: ["unavailableTitle", "unavailableBody"],
  unsupported: ["unavailableTitle", "unavailableBody"],
  "signed-out": ["signedOutTitle", "signedOutBody"],
  off: ["capOffTitle", "capOffBody"],
  forbidden: ["capForbiddenTitle", "capForbiddenBody"],
  "scope-required": ["capScopeTitle", "capScopeBody"],
  unreachable: ["capUnreachableTitle", "capUnreachableBody"],
  "no-workspace": ["capNoWorkspaceTitle", "capNoWorkspaceBody"],
  "no-access": ["capNoAccessTitle", "capNoAccessBody"],
  "workspace-inactive": ["capInactiveTitle", "capInactiveBody"],
} as const satisfies Record<UnavailableReason, readonly [string, string]>;

export function Unavailable({ dark, reason = "server" }: { dark?: boolean; reason?: UnavailableReason }) {
  const t = useT(shellMessages);
  const { capabilities } = useRuntime();
  const { pathname, search, hash } = useLocation();
  // A build that can sign in asks for it; one that cannot says so.
  const canSignIn = useHostSignIn();
  const refused = useCertificateWarning() !== null;
  const signIn = !dark && reason === "signed-out" && canSignIn;
  const [titleKey, bodyKey] = dark
    ? (["darkTitle", "darkBody"] as const)
    : signIn
      ? (["signInNeededTitle", "signInNeededBody"] as const)
      : reason === "unreachable" && refused
        ? (["capCertificateTitle", "capCertificateBody"] as const)
        : UNAVAILABLE_TEXT[reason];
  if (!dark && reason === "no-workspace")
    return (
      <div className="main" style={{ padding: 28 }}>
        <NoWorkspaceNotice fallback={{ title: t(titleKey), body: t(bodyKey) }} />
      </div>
    );
  let action = (
    <Link className="btn" to="/">
      {t("backHome")}
    </Link>
  );
  if (!dark && reason === "unreachable" && capabilities.refresh) {
    const refresh = capabilities.refresh;
    action = (
      <button type="button" className="btn" onClick={() => refresh()}>
        {t("retry")}
      </button>
    );
  } else if (!dark && reason === "scope-required") {
    action = (
      <Link className="btn-p" to="/login" state={{ from: `${pathname}${search}${hash}` }}>
        {t("signInAgain")}
      </Link>
    );
  } else if (signIn) {
    action = (
      <Link className="btn-p" to="/login" state={{ from: `${pathname}${search}${hash}` }}>
        {t("signIn")}
      </Link>
    );
  }
  return (
    <div className="main" style={{ padding: 28 }}>
      <StateNotice tone={dark ? "warn" : "neutral"} title={t(titleKey)} body={t(bodyKey)} action={action} />
    </div>
  );
}

/**
 * Following a link inside a screen removes the link with its screen, which drops focus to the
 * document: where Tab goes next is then up to the browser, and a dialog opened there has nothing
 * to return focus to. After a path change that leaves nothing focused, focus moves to the new
 * screen's frame. Focus that is still somewhere (the rail, a field the screen focused, a dialog)
 * stays there. The frame stays focusable until the next press on the page, so a dialog can
 * return focus to it, then stops: a click must not land on it, or the page keys would no longer
 * scroll the column that was clicked.
 */
function useRouteFocus(frame: RefObject<HTMLElement | null>, pathname: string) {
  const shown = useRef(pathname);
  useEffect(() => {
    if (shown.current === pathname) return;
    shown.current = pathname;
    const el = frame.current;
    const active = document.activeElement;
    if (!el || (active && active !== document.body)) return;
    el.tabIndex = -1;
    el.addEventListener("pointerdown", () => el.removeAttribute("tabindex"), { once: true });
    el.focus({ preventScroll: true });
  }, [frame, pathname]);
}

export function AppShell({ children }: { children: ReactNode }) {
  const t = useT(shellMessages);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  const [iosHelpOpen, setIosHelpOpen] = useState(false);
  const location = useLocation();
  const routeFrame = useRef<HTMLDivElement>(null);
  useRouteFocus(routeFrame, location.pathname);
  const switchingTo = useSession((s) => s.switchingTo);
  const workspaceId = useSession((s) => s.workspace?.id ?? null);
  const screen = useCurrentScreen();
  const dock = showsDock(screen);
  const workbench = useAvailability("workbench");
  useDockPersistence();
  const showShortcuts = useCallback(() => setHelpOpen(true), []);
  const install = useInstallAction(() => setIosHelpOpen(true));
  const { platform } = useRuntime();
  useNavigationShortcuts(platform);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (bindingMatches(e, GLOBAL_SHORTCUTS.palette, platform)) {
        e.preventDefault();
        setHelpOpen(false);
        setPaletteOpen((o) => !o);
      } else if (bindingMatches(e, GLOBAL_SHORTCUTS.help, platform)) {
        e.preventDefault();
        setPaletteOpen(false);
        setHelpOpen(true);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [platform]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: close the palette whenever the route changes
  useEffect(() => setPaletteOpen(false), [location.pathname]);

  // Never show the previous workspace's content while switching.
  if (switchingTo) return <ShellSkeleton label={t("switchingTo", { name: switchingTo.name })} />;

  return (
    // Scoped override: the Workbench board draws the whole shell dark. Tokens resolve from
    // this attribute inside the shell only; <html> and the saved preference stay untouched.
    <div className="shell" data-theme={shellThemeFor(screen, workbench)}>
      <Topbar onOpenPalette={() => setPaletteOpen(true)} onShowShortcuts={showShortcuts} onInstall={install} />
      <div className="body">
        <Rail />
        <div className="shell-main">
          <StopBarSlot />
          <SystemBanners />
          {/* Row frame: screens that render a side column next to their <main> sit side by side. */}
          <div className="shell-route" ref={routeFrame}>
            <Suspense key={workspaceId ?? "none"} fallback={<PageFallback />}>
              {children}
            </Suspense>
          </div>
        </div>
        {dock && <MiniAppDock />}
      </div>
      <BottomNav />
      <CommandPalette open={paletteOpen} onClose={() => setPaletteOpen(false)} onShowShortcuts={showShortcuts} />
      <ShortcutHelp open={helpOpen} onClose={() => setHelpOpen(false)} />
      <IosInstallHelp open={iosHelpOpen} onClose={() => setIosHelpOpen(false)} />
      <PwaPrompts onInstall={install} />
    </div>
  );
}
