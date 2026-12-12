import { NavLink } from "react-router";
import { useT } from "../../runtime";
import { auditMessages } from "./messages";

const ITEMS = [
  { to: "/settings", key: "nav.account" },
  { to: "/members", key: "nav.members" },
  { to: "/shared", key: "nav.approvals" },
  { to: "/usage", key: "nav.usage" },
  { to: "/audit", key: "nav.audit" },
  { to: "/partners/invite", key: "nav.partners" },
  { to: "/plugins", key: "nav.connectors" },
] as const;

/**
 * Local copy of the workspace settings navigation drawn on the admin boards.
 * Requested as a shared shell component; kept here until the integrator owns it.
 */
export function SettingsNav() {
  const t = useT(auditMessages);
  return (
    <nav className="side" aria-label={t("settingsNav")} style={{ flex: "1 1 230px", maxWidth: 260, padding: "18px 12px" }}>
      <div className="eyebrow" style={{ padding: "0 10px 10px" }}>
        {t("workspace")}
      </div>
      <ul className="col" style={{ listStyle: "none", margin: 0, padding: 0, gap: 2 }}>
        {ITEMS.map((i) => (
          <li key={i.to}>
            {/* A page's own detail views (a trace under the Audit log) keep its item current. */}
            <NavLink to={i.to} className={({ isActive }) => (isActive ? "list-i on" : "list-i")}>
              {t(i.key)}
            </NavLink>
          </li>
        ))}
      </ul>
    </nav>
  );
}
