import { Button, Icon, Skeleton } from "@dewee/ui";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { Link } from "react-router";
import { canManageMembers } from "../../features/sharing/members";
import { sharingMessages } from "../../features/sharing/messages";
import type { PartnerWorkspace, ShareScope } from "../../features/sharing/partners";
import { LocalDemoBadge, OffNotice, ReasonButton, SettingsLayout } from "../../features/sharing/parts";
import { useSharingSamples } from "../../features/sharing/samples";
import { useRuntime, useT } from "../../runtime";
import { useSession } from "../../shell/session";
import { partnerInviteMessages } from "./messages";
import { ApprovalStep, PartnerStep, ShareStep, type Step, Stepper } from "./steps";

function Globe() {
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
      <circle cx="12" cy="12" r="9" />
      <path d="M3 12h18M12 3c3 3 3 15 0 18M12 3c-3 3-3 15 0 18" />
    </svg>
  );
}

export default function PartnerInviteScreen() {
  const t = useT(partnerInviteMessages);
  const common = useT(sharingMessages);
  const { demo } = useRuntime();
  const owner = useSession((s) => s.workspace?.name ?? "");
  const userId = useSession((s) => s.user?.id ?? null);
  const offId = useId();
  const { samples, pending, failed } = useSharingSamples();
  const local = demo && samples !== undefined;
  const sample = useMemo(() => samples?.demoSharedRoom() ?? null, [samples]);
  const actorRole = useMemo(
    () => samples?.demoMembers(Date.now()).find((m) => m.id === userId && m.status === "active")?.role,
    [samples, userId],
  );
  // Only owners and admins may look up or invite partners; others see a read-only view.
  const canManage = local && canManageMembers(actorRole);
  const partners = canManage ? (samples?.DEMO_PARTNERS ?? null) : null;
  const [step, setStep] = useState<Step>(1);
  // The button that changed the step is replaced by the next step's buttons, so move
  // focus to the new step's content instead of letting it fall back to the page.
  const stepBody = useRef<HTMLDivElement>(null);
  const shownStep = useRef(step);
  useEffect(() => {
    if (shownStep.current === step) return;
    shownStep.current = step;
    stepBody.current?.focus();
  }, [step]);
  const [partner, setPartner] = useState<PartnerWorkspace | null>(null);
  const [scope, setScope] = useState<ShareScope>("room");
  const [notice, setNotice] = useState("");
  const canSend = canManage && partner?.verifiedDomain !== undefined;

  return (
    <SettingsLayout>
      <main
        className="grow"
        style={{
          display: "flex",
          justifyContent: "center",
          alignItems: "flex-start",
          padding: "36px 16px",
          background: "var(--paper-2)",
          position: "relative",
          overflow: "hidden",
          minWidth: 0,
        }}
      >
        <span className="drum-face strong" aria-hidden="true" style={{ width: 760, right: -280, top: -260 }} />
        <div className="card float" style={{ width: "100%", maxWidth: 760, overflow: "hidden", position: "relative" }}>
          <div className="row" style={{ padding: "18px 24px", borderBottom: "1px solid var(--rule)" }}>
            <Globe />
            <div className="grow">
              <div className="row wrap">
                <div className="eyebrow">{t("eyebrow")}</div>
                {local && <LocalDemoBadge />}
              </div>
              <h1 className="h2" style={{ margin: 0 }}>
                {partner ? t("titleNamed", { name: partner.name }) : t("title")}
              </h1>
            </div>
            <Link to="/settings" className="btn-g" aria-label={t("close")} style={{ padding: 8 }}>
              <Icon name="close" size={16} />
            </Link>
          </div>
          <Stepper step={step} />
          <div ref={stepBody} tabIndex={-1} className="col" style={{ padding: "20px 24px", gap: 14 }}>
            {pending && <Skeleton lines={2} />}
            {!pending && failed && <OffNotice id={offId} title={common("samplesFailedTitle")} body={common("samplesFailedBody")} />}
            {!pending && !failed && !local && <OffNotice id={offId} title={t("lookupOffTitle")} body={t("lookupOff")} />}
            {local && !canManage && <OffNotice id={offId} title={t("viewOnly")} body={common("managersOnly")} />}
            {step === 1 && (
              <PartnerStep
                partners={partners}
                demoHandle={samples?.DEMO_PARTNERS[0]?.handle}
                found={partner}
                onFound={setPartner}
                offId={offId}
              />
            )}
            {step === 2 && partner && (
              <ShareStep
                partner={partner}
                scope={scope}
                onScope={setScope}
                room={sample?.name ?? ""}
                owner={owner}
                retentionYears={sample?.retentionYears ?? null}
              />
            )}
            {step === 3 && partner && <ApprovalStep partner={partner} />}
            <div className="sr" role="status">
              {notice}
            </div>
            {local && <div className="small muted">{common("demoLocal")}</div>}
          </div>
          <div className="row wrap" style={{ padding: "14px 24px", borderTop: "1px solid var(--rule)", justifyContent: "flex-end" }}>
            {step === 1 && (
              <ReasonButton variant="primary" off={!canManage} reasonId={offId} disabled={canManage && !canSend} onClick={() => setStep(2)}>
                {t("next")}
              </ReasonButton>
            )}
            {step === 2 && (
              <>
                <Button variant="ghost" onClick={() => setStep(1)}>
                  {t("back")}
                </Button>
                <ReasonButton
                  variant="primary"
                  off={!canManage}
                  reasonId={offId}
                  disabled={canManage && !canSend}
                  onClick={() => {
                    setNotice("");
                    setStep(3);
                  }}
                >
                  {t("send")}
                </ReasonButton>
              </>
            )}
            {step === 3 && (
              <>
                <Button
                  variant="ghost"
                  onClick={() => {
                    setNotice(t("cancelled"));
                    setStep(2);
                  }}
                >
                  {t("cancelRequest")}
                </Button>
                <Link to="/settings" className="btn-p">
                  {t("done")}
                </Link>
              </>
            )}
          </div>
        </div>
      </main>
    </SettingsLayout>
  );
}
