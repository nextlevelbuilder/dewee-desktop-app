import { Chip, Icon } from "@dewee/ui";
import { type FormEvent, useId, useState } from "react";
import { sharingMessages } from "../../features/sharing/messages";
import { checkPartnerHandle, findPartner, type PartnerWorkspace, type ShareScope, shareStatusView } from "../../features/sharing/partners";
import { ReasonButton } from "../../features/sharing/parts";
import { useT } from "../../runtime";
import { partnerInviteMessages } from "./messages";

export type Step = 1 | 2 | 3;

export function Stepper({ step }: { step: Step }) {
  const t = useT(partnerInviteMessages);
  const items = [t("step1"), t("step2"), t("step3")];
  return (
    <ol
      className="row wrap"
      aria-label={t("steps")}
      style={{ listStyle: "none", margin: 0, padding: "12px 24px", gap: 8, borderBottom: "1px solid var(--rule)" }}
    >
      {items.map((label, i) => {
        const n = i + 1;
        const cls = n < step ? "chip chip-ok" : n === step ? "chip" : "chip chip-n";
        return (
          <li key={label} className={cls} aria-current={n === step ? "step" : undefined}>
            {n < step && <Icon name="check" size={12} />}
            {label}
            {n < step && <span className="sr"> ({t("stepDone")})</span>}
          </li>
        );
      })}
    </ol>
  );
}

export function partnerSummary(p: PartnerWorkspace, verifiedLabel: string): string {
  return [p.handle, p.hosting, p.verifiedDomain ? verifiedLabel : null].filter(Boolean).join(" · ");
}

/** Step 1: find the partner workspace. Lookup is local in demo and unavailable otherwise. */
export function PartnerStep({
  partners,
  demoHandle,
  found,
  onFound,
  offId,
}: {
  partners: readonly PartnerWorkspace[] | null;
  /** Sample handle suggested in the demo hint. */
  demoHandle?: string;
  found: PartnerWorkspace | null;
  onFound(p: PartnerWorkspace | null): void;
  offId: string;
}) {
  const t = useT(partnerInviteMessages);
  const inputId = useId();
  const hintId = useId();
  const [value, setValue] = useState(found?.handle ?? "");
  const [error, setError] = useState<"empty" | "invalid" | "not-found" | null>(null);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!partners) return;
    const check = checkPartnerHandle(value);
    if (!check.ok) return setError(check.reason);
    const match = findPartner(partners, check.handle);
    setError(match ? null : "not-found");
    onFound(match ?? null);
  };
  return (
    <form className="col" style={{ gap: 10 }} onSubmit={submit} noValidate>
      <div className="field">
        <label htmlFor={inputId}>{t("partnerWorkspace")}</label>
        <div className="row">
          <input
            id={inputId}
            className="input grow"
            value={value}
            autoComplete="off"
            aria-invalid={error !== null}
            aria-describedby={hintId}
            onChange={(e) => {
              setValue(e.target.value);
              setError(null);
              if (found) onFound(null);
            }}
          />
          <ReasonButton type="submit" off={!partners} reasonId={offId}>
            {t("find")}
          </ReasonButton>
        </div>
      </div>
      <div
        id={hintId}
        className={error ? "small" : "small muted"}
        role={error ? "alert" : undefined}
        style={error ? { color: "var(--danger)" } : undefined}
      >
        {error ? t(`err_${error}`) : t("partnerHint")}
        {partners && demoHandle && !error && ` ${t("demoHint", { handle: demoHandle })}`}
      </div>
      {found && (
        <div className="card pad col" style={{ gap: 6 }}>
          <b>{found.name}</b>
          <div className="small muted">{partnerSummary(found, "")}</div>
          <div className="row wrap">
            {found.verifiedDomain ? (
              <Chip tone="ok">{t("verifiedDomain", { domain: found.verifiedDomain })}</Chip>
            ) : (
              <Chip tone="warn">{t("unverified")}</Chip>
            )}
          </div>
          {!found.verifiedDomain && <div className="s13 sub">{t("unverifiedBody")}</div>}
        </div>
      )}
    </form>
  );
}

/** Step 2: what to share, with explicit can / cannot lists and retention. */
export function ShareStep({
  partner,
  scope,
  onScope,
  room,
  owner,
  retentionYears,
}: {
  partner: PartnerWorkspace;
  scope: ShareScope;
  onScope(s: ShareScope): void;
  room: string;
  owner: string;
  retentionYears: number | null;
}) {
  const t = useT(partnerInviteMessages);
  const can = [scope === "room" ? t("canRoom") : t("canDirect"), t("canMention"), t("canBring")];
  const cannot = [t("cannotOther"), t("cannotDownload"), t("cannotElsewhere")];
  return (
    <>
      <div className="field">
        {t("partnerWorkspace")}
        <div className="input">{partnerSummary(partner, t("verifiedDomain", { domain: partner.verifiedDomain ?? "" }))}</div>
      </div>
      <fieldset className="card pad col" style={{ margin: 0 }}>
        <legend className="s13" style={{ fontWeight: 600, padding: "0 6px" }}>
          {t("share")}
        </legend>
        <label className="row s13">
          <input type="radio" name="share-scope" checked={scope === "room"} onChange={() => onScope("room")} />
          <span className="grow">
            <b>{t("oneRoom")}</b> · {t("oneRoomDetail", { room })}
          </span>
        </label>
        <label className="row s13">
          <input type="radio" name="share-scope" checked={scope === "direct"} onChange={() => onScope("direct")} />
          <span className="grow">
            <b>{t("direct")}</b> {t("directDetail")}
          </span>
        </label>
        {scope === "direct" && <div className="small muted">{t("directNote")}</div>}
      </fieldset>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit,minmax(min(280px,100%),1fr))", gap: 12 }}>
        {(
          [
            ["theyCan", can],
            ["theyCannot", cannot],
          ] as const
        ).map(([title, list]) => (
          <div key={title} className="card pad col s13">
            <b>{t(title)}</b>
            <ul style={{ margin: 0, paddingLeft: 18 }}>
              {list.map((x) => (
                <li key={x}>{x}</li>
              ))}
            </ul>
          </div>
        ))}
      </div>
      <div className="s13 sub">{retentionYears ? t("retention", { owner, years: retentionYears }) : t("retentionGeneric", { owner })}</div>
    </>
  );
}

/** Step 3: request pending at the partner owner. */
export function ApprovalStep({ partner }: { partner: PartnerWorkspace }) {
  const t = useT(partnerInviteMessages);
  const common = useT(sharingMessages);
  const status = shareStatusView("pending");
  return (
    <div className="col" role="status" style={{ gap: 10 }}>
      <div className="row wrap">
        <b className="grow">{t("pendingTitle", { name: partner.name })}</b>
        <Chip tone={status.tone}>{common(status.key)}</Chip>
      </div>
      <div className="s13 sub">{t("pendingBody")}</div>
    </div>
  );
}
