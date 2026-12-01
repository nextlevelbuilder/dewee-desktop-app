import { NavLink } from "react-router";
import { useT } from "../../runtime";
import { usageMessages } from "./messages";

const ITEMS = [
  { to: "/settings", key: "navAccount" },
  { to: "/members", key: "navMembers" },
  { to: "/shared", key: "navApprovals" },
  { to: "/usage", key: "navUsage" },
  { to: "/audit", key: "navAudit" },
  { to: "/partners/invite", key: "navPartners" },
  { to: "/plugins", key: "navConnectors" },
] as const;

/** Local copy of the workspace settings navigation until a shared one exists. */
export function SettingsNav() {
  const t = useT(usageMessages);
  return (
    <nav className="side ak-side ak-w230" aria-label={t("nav")}>
      <div className="eyebrow" style={{ padding: "0 10px 10px" }}>
        {t("navTitle")}
      </div>
      {ITEMS.map((item) => (
        <NavLink key={item.to} to={item.to} end className={({ isActive }) => (isActive ? "list-i on" : "list-i")}>
          {t(item.key)}
        </NavLink>
      ))}
    </nav>
  );
}
