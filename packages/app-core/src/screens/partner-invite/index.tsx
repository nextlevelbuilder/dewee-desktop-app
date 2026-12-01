import { Button, Icon } from "@dewee/ui";
import { useId, useMemo, useState } from "react";
import { Link } from "react-router";
import { DEMO_PARTNERS, demoSharedRoom } from "../../features/sharing/demo";
import { sharingMessages } from "../../features/sharing/messages";
import type { PartnerWorkspace, ShareScope } from "../../features/sharing/partners";
import { LocalDemoBadge, OffNotice, SettingsLayout } from "../../features/sharing/parts";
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
  const offId = useId();
  const sample = useMemo(() => (demo ? demoSharedRoom() : null), [demo]);
  const [step, setStep] = useState<Step>(1);
  const [partner, setPartner] = useState<PartnerWorkspace | null>(null);
  const [scope, setScope] = useState<ShareScope>("room");
  const [notice, setNotice] = useState("");
  const canSend = demo && partner?.verifiedDomain !== undefined;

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
                {demo && <LocalDemoBadge />}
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
          <div className="col" style={{ padding: "20px 24px", gap: 14 }}>
            {!demo && <OffNotice id={offId} title={t("lookupOffTitle")} body={t("lookupOff")} />}
            {step === 1 && <PartnerStep partners={demo ? DEMO_PARTNERS : null} found={partner} onFound={setPartner} offId={offId} />}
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
            {demo && <div className="small muted">{common("demoLocal")}</div>}
          </div>
          <div className="row wrap" style={{ padding: "14px 24px", borderTop: "1px solid var(--rule)", justifyContent: "flex-end" }}>
            {step === 1 && (
              <Button variant="primary" disabled={!canSend} onClick={() => setStep(2)}>
                {t("next")}
              </Button>
            )}
            {step === 2 && (
              <>
                <Button variant="ghost" onClick={() => setStep(1)}>
                  {t("back")}
                </Button>
                <Button
                  variant="primary"
                  disabled={!canSend}
                  aria-describedby={demo ? undefined : offId}
                  onClick={() => {
                    setNotice("");
                    setStep(3);
                  }}
                >
                  {t("send")}
                </Button>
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
