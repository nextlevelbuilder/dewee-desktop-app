import { Icon } from "@dewee/ui";
import { Link, useLocation } from "react-router";
import { create } from "zustand";
import { panelHref } from "../features/apps/panel/panel-link";
import { useT } from "../runtime";
import { shellMessages } from "./messages";

export interface DockApp {
  id: string;
  name: string;
  /** Short monogram shown when there is no icon image. */
  mono: string;
  color?: string;
  iconUrl?: string;
  trust: "official" | "community";
  href: string;
}

interface DockState {
  apps: DockApp[];
  activeId: string | null;
  setApps(apps: DockApp[]): void;
  setActive(id: string | null): void;
}

/** Installed mini-apps for the current workspace, filled by the apps feature. */
export const useDock = create<DockState>((set) => ({
  apps: [],
  activeId: null,
  setApps: (apps) => set({ apps }),
  setActive: (activeId) => set({ activeId }),
}));

export function MiniAppDock() {
  const t = useT(shellMessages);
  const { apps, activeId } = useDock();
  // Each pinned app opens as a panel beside the current room.
  const location = useLocation();
  const official = apps.filter((a) => a.trust === "official");
  const community = apps.filter((a) => a.trust === "community");
  const item = (a: DockApp) => (
    <Link
      key={a.id}
      to={panelHref(a.id, location)}
      aria-label={a.trust === "community" ? `${a.name} (community)` : a.name}
      title={a.name}
      className={["app-ic", a.iconUrl ? "img" : "", a.id === activeId ? "on" : ""].filter(Boolean).join(" ")}
      style={a.iconUrl ? undefined : { color: a.color }}
    >
      {a.iconUrl ? <img src={a.iconUrl} alt="" /> : a.mono}
      {a.trust === "community" && (
        <span className="badge" aria-hidden="true" style={{ color: "var(--warning-ink)" }}>
          c
        </span>
      )}
    </Link>
  );
  return (
    <nav aria-label={t("miniApps")} className="dock">
      {official.map(item)}
      {official.length > 0 && community.length > 0 && <span className="dock-sep" aria-hidden="true" />}
      {community.map(item)}
      {apps.length > 0 && <span className="dock-sep" aria-hidden="true" />}
      <Link to="/apps" aria-label={t("addMiniApp")} title={t("addMiniApp")} className="ri" style={{ width: 40, height: 40 }}>
        <Icon name="plus" size={18} />
      </Link>
    </nav>
  );
}
