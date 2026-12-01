import { Icon } from "@dewee/ui";
import type { ConformanceResult, ConformanceRow, Connector } from "../../features/apps/types";
import { useT } from "../../runtime";
import { pluginsMessages } from "./messages";

const COLUMNS = ["tools", "forms", "apps", "tasks"] as const;

/** Result as icon plus words, never colour alone. */
function Result({ value }: { value: ConformanceResult }) {
  const t = useT(pluginsMessages);
  if (value === "verified") {
    return (
      <span className="row" style={{ gap: 4, color: "var(--success-ink)" }}>
        <Icon name="check" size={14} />
        {t("result_verified")}
      </span>
    );
  }
  if (value === "failed") {
    return (
      <span className="row" style={{ gap: 4, color: "var(--danger)" }}>
        <Icon name="close" size={14} />
        {t("result_failed")}
      </span>
    );
  }
  return (
    <span className="muted">
      <span aria-hidden="true">— </span>
      {t("result_not-offered")}
    </span>
  );
}

export function ConformanceTable({ rows, connectors }: { rows: ConformanceRow[]; connectors: Connector[] }) {
  const t = useT(pluginsMessages);
  // Rows reference connectors by id; show the same display name as the connector card.
  const nameOf = (id: string) => connectors.find((c) => c.id === id)?.name ?? t("unknownServer");
  return (
    <div className="card" style={{ overflowX: "auto" }}>
      <table className="tbl" style={{ minWidth: 620 }}>
        <caption className="sr">{t("conformanceCaption")}</caption>
        <thead>
          <tr>
            <th scope="col">{t("server")}</th>
            <th scope="col">{t("protocol")}</th>
            {COLUMNS.map((c) => (
              <th key={c} scope="col">
                {t(c)}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.connectorId}>
              <th scope="row" style={{ background: "transparent", borderTop: "1px solid var(--rule)", fontWeight: 500 }}>
                {nameOf(row.connectorId)}
              </th>
              <td className="mono">{t(`protocol_${row.protocol}`)}</td>
              {COLUMNS.map((c) => (
                <td key={c}>
                  <Result value={row[c]} />
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
