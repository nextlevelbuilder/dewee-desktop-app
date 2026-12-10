import { Icon } from "@dewee/ui";
import { Link, useLocation } from "react-router";
import { create } from "zustand";
import { panelHref } from "../features/apps/panel/panel-link";
import { useAvailability, useT } from "../runtime";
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
  /** Pinned mini-apps, in dock order. */
  apps: DockApp[];
  activeId: string | null;
  /**
   * Mini-apps installed in the current workspace, as the app catalog lists them; null
   * while the catalog is not known. Saved pins are restored only against this list, so
   * name, icon and trust always come from the catalog.
   */
  installed: readonly DockApp[] | null;
  setApps(apps: DockApp[]): void;
  setActive(id: string | null): void;
  /** Called by the owner of the app catalog (or demo data) whenever it learns the installed list. */
  setInstalled(apps: readonly DockApp[] | null): void;
}

/** Pinned and installed mini-apps for the current workspace, filled by the apps feature. */
export const useDock = create<DockState>((set) => ({
  apps: [],
  activeId: null,
  installed: null,
  setApps: (apps) => set({ apps }),
  setActive: (activeId) => set({ activeId }),
  setInstalled: (installed) => set({ installed }),
}));

export function MiniAppDock() {
  const t = useT(shellMessages);
  const { apps, activeId } = useDock();
  // Each pinned app opens as a panel beside the current room.
  const location = useLocation();
  const appsAvailable = useAvailability("apps") !== "gated";
  const official = apps.filter((a) => a.trust === "official");
  const community = apps.filter((a) => a.trust === "community");
  const item = (a: DockApp) => (
    <Link
      key={a.id}
      to={panelHref(a.id, location)}
      aria-label={a.trust === "community" ? t("communityApp", { name: a.name }) : a.name}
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
      {apps.length > 0 && appsAvailable && <span className="dock-sep" aria-hidden="true" />}
      {appsAvailable && (
        <Link to="/apps" aria-label={t("addMiniApp")} title={t("addMiniApp")} className="ri" style={{ width: 40, height: 40 }}>
          <Icon name="plus" size={18} />
        </Link>
      )}
    </nav>
  );
}
