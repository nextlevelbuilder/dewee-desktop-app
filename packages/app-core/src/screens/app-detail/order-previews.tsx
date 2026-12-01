import { formatVnd } from "@dewee/core";
import { Chip, TrustBadge, Widget } from "@dewee/ui";
import { OffButton } from "../../features/apps/components";
import { appsMessages } from "../../features/apps/messages";
import type { OrdersPreview } from "../../features/apps/types";
import { useT } from "../../runtime";
import { detailMessages } from "./messages";

const TONE = { "needs-reply": "warn", shipped: "ok", "refund-asked": "bad" } as const;

/**
 * Previews of what the orders app renders in the dock and in messages. All content comes
 * from the catalog profile (sample data inside the DEMO DATA page); nothing here reads or
 * moves real orders.
 */
export function OrderPreviews({ preview }: { preview: OrdersPreview }) {
  const t = useT(detailMessages);
  const ta = useT(appsMessages);
  const items = (n: number) => (n === 1 ? t("itemOne") : t("itemMany", { count: n }));
  const { refund } = preview;
  return (
    <section
      aria-label={t("previewsTitle")}
      style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(320px, 100%), 1fr))", gap: 16 }}
    >
      <Widget
        kind={<TrustBadge trust="official">{t("dockPanel")}</TrustBadge>}
        title={t("ordersToday")}
        meta={<span className="tag">{t("previewTag")}</span>}
      >
        <ul className="col" style={{ padding: 12, gap: 8, margin: 0, listStyle: "none" }}>
          {preview.orders.map((o) => (
            <li key={o.id} className="row s13 wrap">
              <span className="mono">{o.id}</span>
              <span className="muted">
                {o.channel} · {items(o.items)}
              </span>
              <span style={{ marginLeft: "auto" }}>
                <Chip tone={TONE[o.state]}>{t(`order_${o.state}`)}</Chip>
              </span>
            </li>
          ))}
        </ul>
      </Widget>
      <Widget
        kind={<TrustBadge trust="official">{t("messageWidget")}</TrustBadge>}
        title={t("refundTitle", { order: refund.order })}
        meta={<span className="tag">{t("previewTag")}</span>}
      >
        <div className="col" style={{ padding: 12, gap: 8 }}>
          <div className="s13">{t("customer", { items: items(refund.items), amount: formatVnd(refund.amountVnd) })}</div>
          <div className="s13 sub">
            {t("agentDraft")} <q lang={refund.draftLang}>{refund.draft}</q>
          </div>
          <div className="row wrap">
            <OffButton small label={t("editReply")} reasonId="order-preview-note" reason={t("previewOnly")} />
            <OffButton small variant="primary" label={t("approveRefund")} reasonId="refund-approval-note" reason={ta("approvalRequired")} />
          </div>
          <div className="small muted" id="order-preview-note">
            {t("previewOnly")}
          </div>
          <div className="row small" id="refund-approval-note" style={{ gap: 6 }}>
            <Chip tone="warn">{ta("approvalRequired")}</Chip>
          </div>
        </div>
      </Widget>
    </section>
  );
}
