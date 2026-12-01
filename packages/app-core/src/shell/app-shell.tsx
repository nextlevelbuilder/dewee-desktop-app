import { Avatar, DemoBadge, Icon, Kbd, logoUrl, StateNotice } from "@dewee/ui";
import { type ReactNode, Suspense, useEffect, useState } from "react";
import { Link, NavLink, useLocation } from "react-router";
import { RAIL } from "../routes";
import { useConnectionState, useRuntime, useT } from "../runtime";
import { CommandPalette } from "./command-palette";
import { shellMessages } from "./messages";
import { MiniAppDock } from "./mini-app-dock";
import { useSession } from "./session";

function ConnectionIndicator() {
  const t = useT(shellMessages);
  const state = useConnectionState();
  const label =
    state === "connected"
      ? t("connected")
      : state === "connecting"
        ? t("connecting")
        : state === "reconnecting"
          ? t("reconnecting")
          : state === "offline"
            ? t("offline")
            : t("signedOut");
  return (
    <span className="row small muted" style={{ gap: 6 }} role="status">
      <span
        className="live"
        aria-hidden="true"
        style={state === "connected" ? undefined : { background: state === "offline" ? "var(--danger)" : "var(--warning)" }}
      />
      {label}
    </span>
  );
}

function Topbar({ onOpenPalette }: { onOpenPalette: () => void }) {
  const t = useT(shellMessages);
  const { demo } = useRuntime();
  const session = useSession();
  return (
    <header className="topbar">
      <Link className="brand" to="/" aria-label={t("brandHome")}>
        <img src={logoUrl} alt="" />
        <b>dewee</b>
      </Link>
      {session.workspace && (
        <button type="button" className="ws" aria-label={`${t("workspaceMenu")}: ${session.workspace.name}`}>
          {session.workspace.name}
          {session.workspace.region && <span className="mono small muted">{session.workspace.region}</span>}
          <span aria-hidden="true">▾</span>
        </button>
      )}
      {demo && <DemoBadge label={t("demo")} title={t("demoTitle")} />}
      <button type="button" className="searchbox" onClick={onOpenPalette} style={{ cursor: "text" }}>
        <Icon name="search" size={14} strokeWidth={2} />
        <span className="grow" style={{ textAlign: "left" }}>
          {t("search")}
        </span>
        <Kbd>{navigator.platform.toLowerCase().includes("mac") ? "⌘K" : "Ctrl K"}</Kbd>
      </button>
      <ConnectionIndicator />
      <Link to="/inbox" className="ri" aria-label={t("notifications")} style={{ width: 36, height: 36 }}>
        <Icon name="bell" size={18} />
      </Link>
      {session.user && <Avatar name={session.user.name} label={t("signedIn", { name: session.user.name })} />}
    </header>
  );
}

function Rail() {
  const t = useT(shellMessages);
  const session = useSession();
  return (
    <nav aria-label={t("primaryNav")} className="rail">
      {RAIL.map((item) => (
        <NavLink
          key={item.to}
          to={item.to}
          end={item.to === "/"}
          aria-label={t(item.label)}
          title={t(item.label)}
          className={({ isActive }) => (isActive ? "ri on" : "ri")}
        >
          <Icon name={item.icon} />
          {item.label === "inbox" && session.inboxCount > 0 && (
            <span
              aria-hidden="true"
              style={{
                position: "absolute",
                top: 6,
                right: 5,
                minWidth: 16,
                height: 16,
                borderRadius: 8,
                background: "var(--seal)",
                color: "#fff",
                fontSize: 10,
                fontWeight: 600,
                display: "grid",
                placeItems: "center",
                padding: "0 4px",
              }}
            >
              {session.inboxCount}
            </span>
          )}
        </NavLink>
      ))}
      <span style={{ flex: 1 }} />
      <NavLink to="/settings" aria-label={t("settings")} title={t("settings")} className={({ isActive }) => (isActive ? "ri on" : "ri")}>
        <Icon name="settings" />
      </NavLink>
      <span className="foot" aria-hidden="true" />
    </nav>
  );
}

function BottomNav() {
  const t = useT(shellMessages);
  return (
    <nav aria-label={t("primaryNav")} className="bottomnav">
      {RAIL.slice(0, 5).map((item) => (
        <NavLink
          key={item.to}
          to={item.to}
          end={item.to === "/"}
          aria-label={t(item.label)}
          className={({ isActive }) => (isActive ? "ri on" : "ri")}
        >
          <Icon name={item.icon} />
        </NavLink>
      ))}
    </nav>
  );
}

export function PageFallback() {
  const t = useT(shellMessages);
  return (
    <div className="main" style={{ padding: 28 }} aria-busy="true">
      <span className="small muted">{t("loading")}</span>
    </div>
  );
}

/** Rendered instead of a screen whose feature the server does not offer. */
export function Unavailable({ dark }: { dark?: boolean }) {
  const t = useT(shellMessages);
  return (
    <div className="main" style={{ padding: 28 }}>
      <StateNotice
        tone={dark ? "warn" : "neutral"}
        title={dark ? t("darkTitle") : t("unavailableTitle")}
        body={dark ? t("darkBody") : t("unavailableBody")}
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
  const [paletteOpen, setPaletteOpen] = useState(false);
  const location = useLocation();
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPaletteOpen((o) => !o);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  // biome-ignore lint/correctness/useExhaustiveDependencies: close the palette whenever the route changes
  useEffect(() => setPaletteOpen(false), [location.pathname]);
  return (
    <div className="shell">
      <Topbar onOpenPalette={() => setPaletteOpen(true)} />
      <div className="body">
        <Rail />
        <Suspense fallback={<PageFallback />}>{children}</Suspense>
        <MiniAppDock />
      </div>
      <BottomNav />
      <CommandPalette open={paletteOpen} onClose={() => setPaletteOpen(false)} />
    </div>
  );
}
