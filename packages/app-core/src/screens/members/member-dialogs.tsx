import { Button, Dialog, StateNotice } from "@dewee/ui";
import { type FormEvent, type ReactNode, useId, useState } from "react";
import {
  type AssignableRole,
  checkInviteEmail,
  checkMemberChange,
  distinctLabel,
  type Member,
  memberLabel,
  type Role,
} from "../../features/sharing/members";
import { sharingMessages } from "../../features/sharing/messages";
import { confirmsName } from "../../features/sharing/partners";
import { ReasonButton } from "../../features/sharing/parts";
import { useT } from "../../runtime";
import { membersMessages } from "./messages";

interface Base {
  workspace: string;
  members: Member[];
  actorRole: Role | undefined;
  onCancel(): void;
}

function Frame({ title, onCancel, children, footer }: { title: string; onCancel(): void; children: ReactNode; footer: ReactNode }) {
  const common = useT(sharingMessages);
  return (
    <Dialog open onClose={onCancel} title={title}>
      <div className="col" style={{ padding: 22, gap: 14 }}>
        <div className="h2">{title}</div>
        {children}
        <div className="small muted">{common("demoLocal")}</div>
        <div className="row wrap" style={{ justifyContent: "flex-end" }}>
          <Button variant="ghost" onClick={onCancel}>
            {common("cancel")}
          </Button>
          {footer}
        </div>
      </div>
    </Dialog>
  );
}

function Refused({ id, reason }: { id?: string; reason: string }) {
  return (
    <div id={id}>
      <StateNotice tone="warn" title={reason} />
    </div>
  );
}

export function RoleDialog({
  member,
  role,
  workspace,
  members,
  actorRole,
  onCancel,
  onConfirm,
}: Base & { member: Member; role: AssignableRole; onConfirm(): void }) {
  const t = useT(membersMessages);
  const name = distinctLabel(member, members);
  const roleName = t(`role_${role}`);
  const check = checkMemberChange(members, actorRole, member.id, { kind: "role", role });
  const refusedId = useId();
  return (
    <Frame
      title={t("roleTitle", { name })}
      onCancel={onCancel}
      footer={
        <ReasonButton variant="primary" off={!check.ok} reasonId={refusedId} onClick={onConfirm}>
          {t("roleConfirm", { role: roleName })}
        </ReasonButton>
      }
    >
      <p className="s13" style={{ margin: 0 }}>
        {t("roleBody", { name, role: roleName, workspace })}
      </p>
      <p className="small muted" style={{ margin: 0 }}>
        {t("account", { email: member.email })}
      </p>
      <p className="s13 sub" style={{ margin: 0 }}>
        {t(`roleDesc_${role}`)}
      </p>
      {!check.ok && <Refused id={refusedId} reason={t(`reason_${check.reason === "no-op" ? "unknown" : check.reason}`)} />}
    </Frame>
  );
}

export function RemoveDialog({ member, workspace, members, actorRole, onCancel, onConfirm }: Base & { member: Member; onConfirm(): void }) {
  const t = useT(membersMessages);
  const common = useT(sharingMessages);
  const inputId = useId();
  const refusedId = useId();
  const [typed, setTyped] = useState("");
  // Typed confirmation uses the plain name; the title, button and e-mail line tell
  // same-name people apart.
  const name = memberLabel(member);
  const label = distinctLabel(member, members);
  const check = checkMemberChange(members, actorRole, member.id, { kind: "remove" });
  const ready = check.ok && confirmsName(typed, name);
  return (
    <Frame
      title={t("removeTitle", { name: label, workspace })}
      onCancel={onCancel}
      footer={
        // A refusal is a linked reason; waiting for the typed name is plain validation.
        <ReasonButton
          variant="danger"
          className="btn"
          off={!check.ok}
          reasonId={refusedId}
          disabled={check.ok && !ready}
          onClick={onConfirm}
        >
          {t("removeConfirm", { name: label })}
        </ReasonButton>
      }
    >
      <p className="small muted" style={{ margin: 0 }}>
        {t("account", { email: member.email })}
      </p>
      <div className="s13">
        {t("removeLead")}
        <ul style={{ margin: "6px 0 0", paddingLeft: 18 }}>
          <li>{t("removeSignOut")}</li>
          <li>{t("removeDevbox")}</li>
          <li>{t("removeTasks")}</li>
        </ul>
      </div>
      {check.ok ? (
        <label className="field" htmlFor={inputId}>
          {common("typeToConfirm", { name })}
          <input id={inputId} className="input" value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" />
        </label>
      ) : (
        <Refused id={refusedId} reason={t(`reason_${check.reason === "no-op" ? "unknown" : check.reason}`)} />
      )}
    </Frame>
  );
}

/** Opened only for owners and admins; the reducer re-checks the actor role on submit. */
export function InviteDialog({ workspace, members, onCancel, onConfirm }: Base & { onConfirm(email: string, role: AssignableRole): void }) {
  const t = useT(membersMessages);
  const emailId = useId();
  const errorId = useId();
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<AssignableRole>("member");
  const [error, setError] = useState<"invalid" | "duplicate" | null>(null);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const check = checkInviteEmail(members, email);
    if (!check.ok) return setError(check.reason);
    onConfirm(check.email, role);
  };
  return (
    <Frame
      title={t("inviteTitle", { workspace })}
      onCancel={onCancel}
      footer={
        <Button variant="primary" type="submit" form={`${emailId}-form`}>
          {t("inviteSend")}
        </Button>
      }
    >
      <form id={`${emailId}-form`} className="col" onSubmit={submit} noValidate>
        <label className="field" htmlFor={emailId}>
          {t("email")}
          <input
            id={emailId}
            className="input"
            type="email"
            autoComplete="off"
            value={email}
            aria-invalid={error !== null}
            aria-describedby={error ? errorId : undefined}
            onChange={(e) => {
              setEmail(e.target.value);
              setError(null);
            }}
          />
        </label>
        {error && (
          <div id={errorId} className="small" role="alert" style={{ color: "var(--danger)" }}>
            {t(`err_${error}`)}
          </div>
        )}
        <label className="field">
          {t("inviteRole")}
          <select className="input" value={role} onChange={(e) => setRole(e.target.value === "admin" ? "admin" : "member")}>
            <option value="member">{t("role_member")}</option>
            <option value="admin">{t("role_admin")}</option>
          </select>
        </label>
      </form>
    </Frame>
  );
}
