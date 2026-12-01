import { NavLink } from "react-router";
import { useT } from "../../runtime";
import { settingsMessages } from "./messages";

type NavKey = "navAccount" | "navMembers" | "navApprovals" | "navUsage" | "navAudit" | "navPartners" | "navConnectors";

/** Settings destinations. Pages other than this one are owned by other screens. */
const ITEMS: { to: string; key: NavKey }[] = [
  { to: "/settings", key: "navAccount" },
  { to: "/members", key: "navMembers" },
  { to: "/shared", key: "navApprovals" },
  { to: "/usage", key: "navUsage" },
  { to: "/audit", key: "navAudit" },
  { to: "/partners/invite", key: "navPartners" },
  { to: "/plugins", key: "navConnectors" },
];

function Links() {
  const t = useT(settingsMessages);
  return ITEMS.map((item) => (
    <NavLink key={item.to} to={item.to} end className={({ isActive }) => (isActive ? "list-i on" : "list-i")}>
      {t(item.key)}
    </NavLink>
  ));
}

/** Side column on wide windows. */
export function SettingsSideNav() {
  const t = useT(settingsMessages);
  return (
    <nav aria-label={t("navLabel")} className="side st-settings-side">
      <div className="eyebrow" style={{ padding: "0 10px 10px" }}>
        {t("navGroup")}
      </div>
      <Links />
    </nav>
  );
}

/** Horizontal tabs on narrow windows, where the side column is hidden. */
export function SettingsTabs() {
  const t = useT(settingsMessages);
  return (
    <nav aria-label={t("navLabel")} className="st-settings-tabs">
      <Links />
    </nav>
  );
}
