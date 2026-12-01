import { Button, Chip, Dialog } from "@dewee/ui";
import { type ReactNode, useId, useState } from "react";
import { sharingMessages } from "../../features/sharing/messages";
import { confirmsName, type SharedRoomSample, shareStatusView } from "../../features/sharing/partners";
import { OFF_STYLE, ReasonButton } from "../../features/sharing/parts";
import { useT } from "../../runtime";
import { sharedMessages } from "./messages";

function EndSharingDialog({ room, onCancel, onConfirm }: { room: SharedRoomSample; onCancel(): void; onConfirm(): void }) {
  const t = useT(sharedMessages);
  const common = useT(sharingMessages);
  const inputId = useId();
  const [typed, setTyped] = useState("");
  const partner = room.partner.name;
  return (
    <Dialog open onClose={onCancel} title={t("endTitle", { partner })}>
      <div className="col" style={{ padding: 22, gap: 14 }}>
        <div className="h2">{t("endTitle", { partner })}</div>
        <p className="s13" style={{ margin: 0 }}>
          {t("endBody", { room: room.name, owner: room.ownerOrg, partner })} {t("endCopies")}
        </p>
        <label className="field" htmlFor={inputId}>
          {common("typeToConfirm", { name: room.name })}
          <input id={inputId} className="input" value={typed} autoComplete="off" onChange={(e) => setTyped(e.target.value)} />
        </label>
        <div className="small muted">{common("demoLocal")}</div>
        <div className="row wrap" style={{ justifyContent: "flex-end" }}>
          <Button variant="ghost" onClick={onCancel}>
            {common("cancel")}
          </Button>
          <Button variant="danger" className="btn" disabled={!confirmsName(typed, room.name)} onClick={onConfirm}>
            {t("endConfirm")}
          </Button>
        </div>
      </div>
    </Dialog>
  );
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="row wrap" style={{ gap: "2px 10px" }}>
      <dt className="grow">{label}</dt>
      <dd style={{ margin: 0 }}>{children}</dd>
    </div>
  );
}

const POLICIES = [
  ["every", "everyBody"],
  ["task", "taskBody"],
  ["risk", "riskBody"],
] as const;

export function RoomPanel({
  room,
  canManage,
  onEnd,
  onCancelEnd,
  ending,
  onAskEnd,
}: {
  room: SharedRoomSample;
  /** Owners and admins only; others get a read-only view with the reason. */
  canManage: boolean;
  ending: boolean;
  onAskEnd(): void;
  onCancelEnd(): void;
  onEnd(): void;
}) {
  const t = useT(sharedMessages);
  const common = useT(sharingMessages);
  const policyNote = useId();
  const roleNote = useId();
  const status = shareStatusView(room.status);
  const p = room.partner;
  return (
    <aside className="sh-aside" aria-label={t("permissions")}>
      <h2 className="eyebrow" style={{ margin: 0 }}>
        {t("permissions")}
      </h2>
      <div className="card pad col s13">
        <dl className="col" style={{ margin: 0 }}>
          <Row label={t("partner", { name: p.name })}>
            <Chip tone={status.tone}>{common(status.key)}</Chip>
          </Row>
          <Row label={t("verified")}>{p.verifiedDomain ? <span className="mono small">{p.verifiedDomain}</span> : t("unverified")}</Row>
          <Row label={t("partnerAgents")}>{t("replyWhenMentioned")}</Row>
          <Row label={t("filesToPartner")}>
            <Chip tone={room.filesToPartner === "blocked" ? "bad" : "ok"}>{t(`files_${room.filesToPartner}`)}</Chip>
          </Row>
          <Row label={t("miniApps")}>
            {room.partnerMiniApps.length ? t("miniAppsOnly", { apps: room.partnerMiniApps.join(", ") }) : t("miniAppsNone")}
          </Row>
        </dl>
        {room.status === "active" && (
          <ReasonButton
            variant="danger"
            style={{ alignSelf: "flex-start", padding: "4px 0" }}
            off={!canManage}
            reasonId={roleNote}
            onClick={onAskEnd}
          >
            {t("endSharing")}
          </ReasonButton>
        )}
        {!canManage && (
          <div id={roleNote} className="small sub">
            {common("managersOnly")}
          </div>
        )}
      </div>
      <h2 className="eyebrow" style={{ margin: 0 }}>
        {t("approvals")}
      </h2>
      {/* Read-only but reachable: each radio is aria-disabled, points at the reason, and stays on the current policy (controlled, with a no-op onChange). */}
      <fieldset className="card pad col" style={{ margin: 0 }} aria-describedby={policyNote}>
        <legend className="s13" style={{ fontWeight: 600, padding: "0 6px" }}>
          {t("whenAsk")}
        </legend>
        {POLICIES.map(([key, body]) => (
          <label key={key} className="row s13" style={{ alignItems: "flex-start" }}>
            <input
              type="radio"
              name="approval-policy"
              value={key}
              checked={room.approvalPolicy === key}
              aria-disabled="true"
              aria-describedby={policyNote}
              style={OFF_STYLE}
              onChange={() => {}}
            />
            <span>
              <b>{t(key)}</b>
              {key === "risk" && (
                <span className="small" style={{ color: "var(--accent-ink)" }}>
                  {" "}
                  {t("recommended")}
                </span>
              )}
              <br />
              <span className="muted">{t(body)}</span>
            </span>
          </label>
        ))}
      </fieldset>
      <div id={policyNote} className="small sub">
        {t("policyOff")}
      </div>
      <div className="small muted">{t("ceiling")}</div>
      {ending && canManage && <EndSharingDialog room={room} onCancel={onCancelEnd} onConfirm={onEnd} />}
    </aside>
  );
}
