import { formatDateTime, formatVnd } from "@dewee/core";
import { Button, Chip } from "@dewee/ui";
import { type ReactNode, useId, useState } from "react";
import { Link } from "react-router";
import { nativeCard } from "../../features/work/board";
import { useIsPast } from "../../features/work/clock";
import { usePendingDecisions } from "../../features/work/hooks";
import { workMessages } from "../../features/work/messages";
import { type Approval, type NativeTask, requesterOf } from "../../features/work/parse";
import { DisabledAction, GuardedButton, StatusChip } from "../../features/work/parts";
import { useWorkSamples } from "../../features/work/samples";
import { useLocale, useT } from "../../runtime";
import type { InboxSamples } from "./index";
import { inboxMessages } from "./messages";

const KIND_TONE = { approval: "accent", question: "warn", result: "ok", miniapp: "neutral", blocked: "bad", task: "neutral" } as const;
type Kind = keyof typeof KIND_TONE;

function KindChip({ kind }: { kind: Kind }) {
  const t = useT(inboxMessages);
  return (
    <span style={{ fontFamily: "'JetBrains Mono', monospace", fontSize: 11 }}>
      <Chip tone={KIND_TONE[kind]}>{t(`kind.${kind}`)}</Chip>
    </span>
  );
}

function Item({ kind, title, meta, side, accent }: { kind: Kind; title: string; meta: ReactNode; side: ReactNode; accent?: boolean }) {
  return (
    <article
      className={accent ? "card pad row wrap drum-corner" : "card pad row wrap"}
      style={{ gap: 14, border: accent ? "1.5px solid var(--accent)" : undefined }}
    >
      <KindChip kind={kind} />
      <div className="grow" style={{ minWidth: 220 }}>
        <b>{title}</b>
        <div className="s13 muted">{meta}</div>
      </div>
      {side}
    </article>
  );
}

export function ApprovalItem({ approval, onReview }: { approval: Approval; onReview: () => void }) {
  const t = useT(inboxMessages);
  const tw = useT(workMessages);
  const locale = useLocale();
  const ctx = useWorkSamples()?.DEMO_APPROVAL_CONTEXT[approval.id];
  const deciding = usePendingDecisions().has(approval.id);
  const expired = useIsPast(approval.expiresAt);
  const pendingId = useId();
  // Who asked, only as the served fields say: an agent when one is named, a person when only a
  // user id is served, and nothing when neither is.
  const requester = requesterOf(approval);
  const meta = ctx
    ? [ctx.agent, ctx.ref, `# ${ctx.room}`, ctx.amountVnd !== undefined ? formatVnd(ctx.amountVnd) : null].filter(Boolean).join(" · ")
    : [
        approval.workflow ? tw(`kind.${approval.workflow.kind}`) : null,
        requester === "agent" ? tw("agent") : requester === "person" ? tw("requesterPerson") : null,
        approval.createdAt ? t("askedAt", { time: formatDateTime(approval.createdAt, locale) }) : null,
      ]
        .filter(Boolean)
        .join(" · ");
  return (
    <Item
      kind="approval"
      accent
      title={approval.summary}
      meta={meta}
      side={
        <>
          {approval.expiresAt && (
            <Chip tone={expired ? "bad" : "warn"}>
              {expired ? tw("expired") : tw("expires", { time: formatDateTime(approval.expiresAt, locale) })}
            </Chip>
          )}
          {deciding && (
            <span id={pendingId}>
              <Chip tone="warn">{tw("pending")}</Chip>
            </span>
          )}
          <GuardedButton variant="primary" onClick={onReview} blocked={deciding} describedBy={pendingId}>
            {t("review")}
          </GuardedButton>
        </>
      }
    />
  );
}

export function TaskItem({ task }: { task: NativeTask }) {
  const t = useT(inboxMessages);
  const tw = useT(workMessages);
  const ctx = useWorkSamples()?.DEMO_TASK_CONTEXT[task.id];
  const card = nativeCard(task);
  // Agent keys are identifiers, not names: a neutral label stands in for them.
  const meta = [ctx?.agent ?? (task.agentKey ? tw("agent") : null), ctx?.ref, task.step].filter(Boolean).join(" · ");
  return (
    <Item
      kind="task"
      title={task.subject}
      meta={meta}
      side={
        <>
          <StatusChip status={card.status} />
          <Link className="btn" to={`/tasks/${encodeURIComponent(task.id)}`}>
            {t("openTask")}
          </Link>
        </>
      }
    />
  );
}

/** Demo-only cards: no client method exists for these yet, so actions stay local and labelled. */
export function DemoExtraItems({ samples }: { samples: InboxSamples }) {
  const { DEMO_QUESTION, DEMO_RESULT, DEMO_ACCESS_REQUEST, DEMO_BLOCKED } = samples;
  const t = useT(inboxMessages);
  const tw = useT(workMessages);
  const [answer, setAnswer] = useState<string | null>(null);
  const [result, setResult] = useState<"accepted" | "changes" | null>(null);
  return (
    <>
      <Item
        kind="question"
        title={DEMO_QUESTION.title}
        meta={`${DEMO_QUESTION.meta} · ${t("askedOnlyYou")}`}
        side={
          answer ? (
            <span className="s13" role="status">
              {t("answered", { answer })} · <span className="muted">{tw("demoOnly")}</span>
            </span>
          ) : (
            DEMO_QUESTION.answers.map((a) => (
              <Button key={a} onClick={() => setAnswer(a)}>
                {a}
              </Button>
            ))
          )
        }
      />
      <Item
        kind="result"
        title={DEMO_RESULT.title}
        meta={DEMO_RESULT.meta}
        side={
          result ? (
            <span className="s13" role="status">
              <Chip tone={result === "accepted" ? "ok" : "neutral"}>{result === "accepted" ? t("accepted") : t("changesRequested")}</Chip>{" "}
              <span className="muted">{tw("demoOnly")}</span>
            </span>
          ) : (
            <>
              <Button onClick={() => setResult("changes")}>{t("requestChanges")}</Button>
              <Button variant="success" onClick={() => setResult("accepted")}>
                {t("acceptResult")}
              </Button>
            </>
          )
        }
      />
      <Item
        kind="miniapp"
        title={DEMO_ACCESS_REQUEST.title}
        meta={DEMO_ACCESS_REQUEST.meta}
        side={<DisabledAction label={t("reviewAccess")} reason={t("reviewAccessOff")} />}
      />
      <Item
        kind="blocked"
        title={DEMO_BLOCKED.title}
        meta={DEMO_BLOCKED.meta}
        side={
          <Link className="btn" to="/onboarding">
            {t("reconnect")}
          </Link>
        }
      />
    </>
  );
}

export function DemoResolved({ samples }: { samples: InboxSamples }) {
  const { DEMO_RESOLVED } = samples;
  const t = useT(inboxMessages);
  const [undoAsked, setUndoAsked] = useState(false);
  return (
    <>
      <div className="divider small muted">{t("earlier", { n: DEMO_RESOLVED.count })}</div>
      <div className="row wrap s13 sub" style={{ padding: "6px 4px", borderBottom: "1px solid var(--rule)" }}>
        <span className="seal" aria-hidden="true" style={{ width: 28, height: 28, fontSize: 14, display: "grid", placeItems: "center" }}>
          {DEMO_RESOLVED.accepted.seal}
        </span>
        <span className="grow">{DEMO_RESOLVED.accepted.text}</span>
        {undoAsked ? (
          <span className="small muted" role="status">
            {t("undoNote")}
          </span>
        ) : (
          <Button variant="ghost" small onClick={() => setUndoAsked(true)}>
            {t("undo")}
          </Button>
        )}
      </div>
      <div className="row s13 sub" style={{ padding: "6px 4px" }}>
        <Chip tone="neutral">{t("deniedChip")}</Chip>
        <span className="grow">{DEMO_RESOLVED.denied.text}</span>
      </div>
    </>
  );
}
