import { useId } from "react";
import { useT } from "../../runtime";
import { onboardingMessages } from "./messages";
import { type NameCheck, WORKSPACE_NAME_MAX } from "./onboarding-logic";

export interface WorkspaceOptions {
  regions: readonly { id: string; label: string; closest: boolean }[];
  invites: readonly { id: string; workspace: string }[];
}

export type Mode = "create" | "join";

/** Step 2 form: choose create or join, then name and region, or the invite to accept. */
export function WorkspaceStep({
  options,
  mode,
  onMode,
  name,
  onName,
  region,
  onRegion,
  inviteId,
  onInvite,
  nameError,
  disabled,
}: {
  options: WorkspaceOptions;
  mode: Mode;
  onMode: (m: Mode) => void;
  name: string;
  onName: (v: string) => void;
  region: string;
  onRegion: (v: string) => void;
  inviteId: string | null;
  onInvite: (id: string) => void;
  nameError: Extract<NameCheck, { ok: false }>["reason"] | null;
  disabled: boolean;
}) {
  const t = useT(onboardingMessages);
  const errorId = useId();
  const choice = (m: Mode, title: string, hint: string) => (
    <label className={mode === m ? "card pad st-choice on" : "card pad st-choice"}>
      <input type="radio" className="sr" name="onboarding-mode" checked={mode === m} disabled={disabled} onChange={() => onMode(m)} />
      <b>{title}</b>
      <span className="small muted" style={{ display: "block" }}>
        {hint}
      </span>
    </label>
  );
  return (
    <div className="grow col" style={{ gap: 10, minWidth: 0 }}>
      <b>{t("createOrJoin")}</b>
      <fieldset className="st-two st-choices" style={{ border: 0, padding: 0, margin: 0 }}>
        <legend className="sr">{t("createOrJoin")}</legend>
        {choice("create", t("createNew"), t("createNewHint"))}
        {choice("join", t("joinInvite"), options.invites.length ? t("invitesWaiting", { n: options.invites.length }) : t("noInvites"))}
      </fieldset>
      {mode === "create" ? (
        <>
          <label className="field">
            {t("workspaceName")}
            <input
              className="input"
              value={name}
              maxLength={WORKSPACE_NAME_MAX + 20}
              disabled={disabled}
              aria-invalid={nameError ? true : undefined}
              aria-describedby={nameError ? errorId : undefined}
              onChange={(e) => onName(e.target.value)}
            />
          </label>
          {nameError && (
            <div id={errorId} className="small" role="alert" style={{ color: "var(--danger)" }}>
              {nameError === "empty" ? t("nameEmpty") : t("nameTooLong", { max: WORKSPACE_NAME_MAX })}
            </div>
          )}
          <label className="field">
            {t("region")}
            <select className="input" value={region} disabled={disabled} onChange={(e) => onRegion(e.target.value)}>
              {options.regions.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.closest ? `${r.label} · ${t("closest")}` : r.label}
                </option>
              ))}
            </select>
          </label>
        </>
      ) : options.invites.length === 0 ? (
        <div className="s13 sub">{t("noInvites")}</div>
      ) : (
        <fieldset className="col" style={{ border: 0, padding: 0, margin: 0, gap: 6 }}>
          <legend className="sr">{t("joinInvite")}</legend>
          {options.invites.map((inv) => (
            <label key={inv.id} className="row s13">
              <input
                type="radio"
                name="onboarding-invite"
                checked={inviteId === inv.id}
                disabled={disabled}
                onChange={() => onInvite(inv.id)}
              />
              {t("inviteFrom", { workspace: inv.workspace })}
            </label>
          ))}
        </fieldset>
      )}
    </div>
  );
}
