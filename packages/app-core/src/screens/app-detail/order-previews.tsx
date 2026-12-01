import { formatVnd } from "@dewee/core";
import { Chip, TrustBadge, Widget } from "@dewee/ui";
import { OffButton } from "../../features/apps/components";
import { appsMessages } from "../../features/apps/messages";
import { useT } from "../../runtime";
import { detailMessages } from "./messages";

type OrderState = "needsReply" | "shipped" | "refundAsked";
const ORDERS: { id: string; channel: string; items: number; state: OrderState }[] = [
  { id: "#SP-8812", channel: "Shopee", items: 3, state: "needsReply" },
  { id: "#TK-2031", channel: "Tiki", items: 1, state: "shipped" },
  { id: "#WEB-118", channel: "Web", items: 2, state: "refundAsked" },
];
const TONE = { needsReply: "warn", shipped: "ok", refundAsked: "bad" } as const;

/**
 * Static previews of what the orders app renders in the dock and in messages. They are
 * sample content inside the DEMO DATA page; nothing here reads or moves real orders.
 */
export function OrderPreviews() {
  const t = useT(detailMessages);
  const ta = useT(appsMessages);
  const items = (n: number) => (n === 1 ? t("itemOne") : t("itemMany", { count: n }));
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
          {ORDERS.map((o) => (
            <li key={o.id} className="row s13 wrap">
              <span className="mono">{o.id}</span>
              <span className="muted">
                {o.channel} · {items(o.items)}
              </span>
              <span style={{ marginLeft: "auto" }}>
                <Chip tone={TONE[o.state]}>{t(o.state)}</Chip>
              </span>
            </li>
          ))}
        </ul>
      </Widget>
      <Widget
        kind={<TrustBadge trust="official">{t("messageWidget")}</TrustBadge>}
        title={t("refundTitle", { order: "#WEB-118" })}
        meta={<span className="tag">{t("previewTag")}</span>}
      >
        <div className="col" style={{ padding: 12, gap: 8 }}>
          <div className="s13">{t("customer", { items: items(2), amount: formatVnd(486000) })}</div>
          <div className="s13 sub">
            {t("agentDraft")} <q lang="vi">Shop đã nhận yêu cầu, hoàn tiền trong 3 ngày.</q>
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
