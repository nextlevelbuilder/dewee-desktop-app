import { formatTime, formatVnd } from "@dewee/core";
import { Chip, Icon } from "@dewee/ui";
import { useQuery } from "@tanstack/react-query";
import { type ReactNode, useEffect, useState } from "react";
import { Link, useLocation } from "react-router";
import { useAvailability, useLocale, useRuntime, useT } from "../../../runtime";
import { useSession } from "../../../shell/session";
import { failureKind, retryOnce, WireShapeError } from "../errors";
import { useConversationScope } from "../scope";
import type { ApprovalWidgetData } from "../types";
import { OffButton } from "../ui-helpers";
import { widgetMessages } from "../widget-messages";

/** True once `expiresAt` has passed; re-renders at the moment it expires. */
function useExpired(expiresAt?: number): boolean {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (expiresAt === undefined || expiresAt <= now) return;
    // Timers cap at about 24.8 days; a later expiry is simply re-checked then.
    const id = setTimeout(() => setNow(Date.now()), Math.min(expiresAt - now + 50, 2 ** 31 - 1));
    return () => clearTimeout(id);
  }, [expiresAt, now]);
  return expiresAt !== undefined && expiresAt <= now;
}

function formatAmount(amount: number, currency: string, locale: string): string {
  if (currency === "VND") return formatVnd(amount);
  try {
    return new Intl.NumberFormat(locale, { style: "currency", currency }).format(amount);
  } catch {
    return `${amount} ${currency}`;
  }
}

function Shell({ label, head, children }: { label: string; head: string; children: ReactNode }) {
  return (
    // biome-ignore lint/a11y/useSemanticElements: a labelled group of decision details inside a message, not a form fieldset
    <div role="group" aria-label={label} className="widget drum-corner" style={{ border: "1.5px solid var(--accent)" }}>
      <div className="col" style={{ padding: 14, gap: 10 }}>
        <div className="row small" style={{ color: "var(--accent-ink)", fontWeight: 600, gap: 6 }}>
          <Icon name="shield" size={14} strokeWidth={2} />
          {head}
        </div>
        {children}
      </div>
    </div>
  );
}

/** Labelled demo sample: decisions stay on this device and nothing is sent. */
function DemoApprovalCard({ data, action }: { data: ApprovalWidgetData; action: string }) {
  const t = useT(widgetMessages);
  const locale = useLocale();
  const me = useSession((s) => s.user);
  const [decision, setDecision] = useState<"approved" | "denied" | null>(null);
  const expired = useExpired(data.expiresAt);
  const decider = data.deciderName ?? "";

  let actions: ReactNode;
  if (decision) {
    actions = (
      <div role="status">
        <Chip tone={decision === "approved" ? "ok" : "bad"}>{decision === "approved" ? t("approvedDemo") : t("deniedDemo")}</Chip>
      </div>
    );
  } else if (expired) {
    actions = <Chip tone="warn">{t("expired")}</Chip>;
  } else if (!me || me.id !== data.deciderId) {
    actions = <div className="small muted">{t("notDecider", { name: decider })}</div>;
  } else {
    actions = (
      <>
        <div className="row wrap">
          <button type="button" className="btn-p" onClick={() => setDecision("approved")}>
            {t("approve")}
          </button>
          <OffButton className="btn" reason={t("editDraftOff")}>
            {t("editDraft")}
          </OffButton>
          <button type="button" className="btn-d" onClick={() => setDecision("denied")}>
            {t("deny")}
          </button>
        </div>
        <div className="small muted">{t("demoDecision")}</div>
      </>
    );
  }

  return (
    <Shell label={t("approvalLabel", { action })} head={t("approvalHead", { name: decider })}>
      <b style={{ fontSize: 15 }}>{action}</b>
      <dl className="s13" style={{ display: "grid", gridTemplateColumns: "100px 1fr", gap: "4px 12px", margin: 0 }}>
        {data.attachment && (
          <>
            <dt className="muted">{t("attachment")}</dt>
            <dd style={{ margin: 0 }}>{data.attachment}</dd>
          </>
        )}
        {data.amount !== undefined && data.currency && (
          <>
            <dt className="muted">{t("total")}</dt>
            <dd className="mono" style={{ margin: 0 }}>
              {formatAmount(data.amount, data.currency, locale)}
            </dd>
          </>
        )}
        {data.expiresAt !== undefined && (
          <>
            <dt className="muted">{t("expires")}</dt>
            <dd style={{ margin: 0 }}>{formatTime(new Date(data.expiresAt), locale)}</dd>
          </>
        )}
      </dl>
      {actions}
    </Shell>
  );
}

interface PendingApproval {
  summary: string;
  expiresAt?: number;
}

/** Finds one pending approval in `exec.approval.list` (`{pending: [...]}` or a bare array). */
export function findPendingApproval(v: unknown, id: string): PendingApproval | null {
  const list = Array.isArray(v)
    ? v
    : typeof v === "object" && v !== null && Array.isArray((v as { pending?: unknown }).pending)
      ? (v as { pending: unknown[] }).pending
      : null;
  if (!list) throw new WireShapeError("exec.approval.list");
  for (const row of list) {
    if (typeof row !== "object" || row === null) continue;
    const r = row as Record<string, unknown>;
    if (r.id !== id) continue;
    const summary = typeof r.commandSummary === "string" ? r.commandSummary : typeof r.command === "string" ? r.command : "";
    return { summary, expiresAt: typeof r.expiresAt === "number" && r.expiresAt > 0 ? r.expiresAt : undefined };
  }
  return null;
}

/**
 * Live approval reference: rendered only from the server's pending approval record, never
 * from message fields. Deciding happens in the trusted Inbox flow, which this card links to
 * with the way back to this conversation.
 */
function LiveApprovalCard({ approvalId }: { approvalId: string }) {
  const t = useT(widgetMessages);
  const locale = useLocale();
  const { transport } = useRuntime();
  const scope = useConversationScope();
  const location = useLocation();
  // A gated or dark (flagged-off) approvals surface is never queried from here.
  const approvals = useAvailability("approvals");
  const available = approvals === "live" || approvals === "demo";
  const q = useQuery({
    queryKey: ["conversation", scope, "exec.approval.list"],
    queryFn: async () => transport.request("exec.approval.list", {}),
    enabled: available,
    retry: retryOnce,
    networkMode: "always",
  });
  const parsed = q.data === undefined ? undefined : safeFind(q.data, approvalId);
  const found = parsed === "unreadable" ? undefined : parsed;
  const expired = useExpired(found?.expiresAt);
  const back = `${location.pathname}${location.search}`;
  const review = `/inbox?review=${encodeURIComponent(approvalId)}&from=${encodeURIComponent(back)}`;

  let body: ReactNode;
  if (!available) body = <div className="small muted">{t("approvalsOff")}</div>;
  else if (q.isPending) body = <div className="small muted">{t("loadingApproval")}</div>;
  else if (q.isError || parsed === "unreadable") {
    body = (
      <div className="row wrap small" role="alert" style={{ gap: 8 }}>
        <span className="grow">{t("approvalCheckFailed")}</span>
        {q.isError && failureKind(q.error) === "retryable" && (
          <button type="button" className="btn btn-sm" onClick={() => void q.refetch()}>
            {t("checkAgain")}
          </button>
        )}
      </div>
    );
  } else if (!found || expired) {
    // The list holds pending items only: absence says nothing about the outcome.
    body = <div className="small muted">{expired ? t("expired") : t("approvalGone")}</div>;
  } else {
    body = (
      <>
        {found.summary && <b style={{ fontSize: 15 }}>{found.summary}</b>}
        {found.expiresAt !== undefined && (
          <div className="s13 muted">
            {t("expires")} · {formatTime(new Date(found.expiresAt), locale)}
          </div>
        )}
        <div className="small muted">{t("liveApprovalBody")}</div>
      </>
    );
  }

  return (
    <Shell label={t("liveApprovalLabel")} head={t("liveApprovalHead")}>
      {body}
      {available && (
        <div className="row wrap">
          <Link className="btn-p" to={review}>
            {t("reviewInInbox")}
          </Link>
        </div>
      )}
    </Shell>
  );
}

function safeFind(v: unknown, id: string): PendingApproval | null | "unreadable" {
  try {
    return findPendingApproval(v, id);
  } catch {
    return "unreadable";
  }
}

/**
 * Approval request in a conversation. Demo builds render the labelled sample; live builds
 * render only the server's record by id, and decisions always happen in the trusted Inbox.
 */
export function ApprovalCard({ data }: { data: ApprovalWidgetData }) {
  const t = useT(widgetMessages);
  const { demo } = useRuntime();
  if (demo && data.action && data.deciderId) return <DemoApprovalCard data={data} action={data.action} />;
  if (data.approvalId) return <LiveApprovalCard approvalId={data.approvalId} />;
  return (
    <Shell label={t("liveApprovalLabel")} head={t("liveApprovalHead")}>
      <div className="small muted">{t("approvalNoRef")}</div>
      <div className="row wrap">
        <Link className="btn" to="/inbox">
          {t("openInbox")}
        </Link>
      </div>
    </Shell>
  );
}
