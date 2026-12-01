import { Skeleton, StateNotice } from "@dewee/ui";
import { type ReactNode, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { Link } from "react-router";
import {
  type AssignableRole,
  canManageMembers,
  distinctLabel,
  type Member,
  type MembersAction,
  membersReducer,
  refusalOf,
} from "../../features/sharing/members";
import { sharingMessages } from "../../features/sharing/messages";
import { LocalDemoBadge, ReasonButton, SettingsLayout } from "../../features/sharing/parts";
import { useSharingSamples } from "../../features/sharing/samples";
import { useRuntime, useT } from "../../runtime";
import { useSession } from "../../shell/session";
import { InviteDialog, RemoveDialog, RoleDialog } from "./member-dialogs";
import { MemberRow } from "./member-row";
import { membersMessages } from "./messages";

type Pending = { kind: "role"; member: Member; role: AssignableRole } | { kind: "remove"; member: Member } | { kind: "invite" } | null;

function MembersTable({ initial, agentCount }: { initial: Member[]; agentCount: number }) {
  const t = useT(membersMessages);
  const common = useT(sharingMessages);
  const session = useSession();
  const [members, setMembers] = useState(initial);
  const [pending, setPending] = useState<Pending>(null);
  const [notice, setNotice] = useState("");
  // After a removal the row's More button is gone, so focus moves to the table rather
  // than falling back to the page. Runs after the dialog's own focus restore.
  const table = useRef<HTMLTableElement>(null);
  const [removals, setRemovals] = useState(0);
  useEffect(() => {
    if (removals > 0) table.current?.focus();
  }, [removals]);
  const close = useCallback(() => setPending(null), []);
  const workspace = session.workspace?.name ?? "";
  const actorRole = members.find((m) => m.id === session.user?.id && m.status === "active")?.role;
  const people = useMemo(() => members.filter((m) => m.status !== "removed").length, [members]);
  const at = () => new Date();
  const readOnlyId = useId();
  const canManage = canManageMembers(actorRole);
  const base = { workspace, members, actorRole, onCancel: close };

  /** Announces what actually happened: the success text only when the state changed. */
  const apply = (action: MembersAction, success: string) => {
    const refusal = refusalOf(members, action);
    if (refusal !== null) {
      const reason =
        refusal === "invalid" || refusal === "duplicate" ? t(`err_${refusal}`) : t(`reason_${refusal === "no-op" ? "unknown" : refusal}`);
      setNotice(t("refused", { reason }));
    } else {
      setMembers(membersReducer(members, action));
      if (action.type === "remove") setRemovals((n) => n + 1);
      setNotice(success);
    }
    close();
  };

  return (
    <main className="sh-primary" style={{ gap: 16 }}>
      <div className="row wrap" style={{ alignItems: "flex-end", gap: 16 }}>
        <div className="grow">
          <div className="row wrap">
            <div className="eyebrow">{t("eyebrow")}</div>
            <LocalDemoBadge />
          </div>
          <h1 className="h1" style={{ marginTop: 6 }}>
            {t(people === 1 ? "peopleOne" : "peopleMany", { count: people })}{" "}
            <span className="em">{t("agents", { count: agentCount })}</span>
          </h1>
        </div>
        <ReasonButton variant="primary" off={!canManage} reasonId={readOnlyId} onClick={() => setPending({ kind: "invite" })}>
          {t("invite")}
        </ReasonButton>
      </div>
      <div className="tile-band thin" aria-hidden="true" />
      {!canManage && (
        <div id={readOnlyId}>
          <StateNotice title={t("readOnly")} />
        </div>
      )}
      <div className="small muted">{common("demoLocal")}</div>
      <div className="sr" role="status">
        {notice}
      </div>
      <div className="card" style={{ overflowX: "auto" }}>
        <table ref={table} tabIndex={-1} className="tbl" style={{ minWidth: 520 }} aria-label={t("tableLabel")}>
          <thead>
            <tr>
              <th scope="col">{t("colName")}</th>
              <th scope="col">{t("colRole")}</th>
              <th scope="col">{t("colStatus")}</th>
              <th scope="col">
                <span className="sr">{t("colActions")}</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {members.map((m) => (
              <MemberRow
                key={m.id}
                member={m}
                members={members}
                actorRole={actorRole}
                onRole={(member, role) => setPending({ kind: "role", member, role })}
                onRemove={(member) => setPending({ kind: "remove", member })}
                onResend={(member) =>
                  apply({ type: "resend", actorRole, id: member.id, at: at() }, t("done_resend", { email: member.email }))
                }
              />
            ))}
          </tbody>
        </table>
      </div>
      <div className="card pad s13 sub drum-corner" style={{ background: "var(--paper-2)" }}>
        {t("consequence")}
      </div>
      {pending?.kind === "role" && (
        <RoleDialog
          {...base}
          member={pending.member}
          role={pending.role}
          onConfirm={() =>
            apply(
              { type: "set-role", actorRole, id: pending.member.id, role: pending.role },
              t("done_role", { name: distinctLabel(pending.member, members), role: t(`role_${pending.role}`) }),
            )
          }
        />
      )}
      {pending?.kind === "remove" && (
        <RemoveDialog
          {...base}
          member={pending.member}
          onConfirm={() =>
            apply(
              { type: "remove", actorRole, id: pending.member.id, at: at() },
              t("done_remove", { name: distinctLabel(pending.member, members) }),
            )
          }
        />
      )}
      {pending?.kind === "invite" && (
        <InviteDialog
          {...base}
          onConfirm={(email, role) => apply({ type: "invite", actorRole, email, role, at: at() }, t("done_invite", { email }))}
        />
      )}
    </main>
  );
}

function Unavailable({ title, body }: { title: string; body: string }) {
  const t = useT(membersMessages);
  return (
    <main className="sh-primary">
      <h1 className="sr">{t("eyebrow")}</h1>
      <StateNotice
        title={title}
        body={body}
        action={
          <Link className="btn" to="/settings">
            {t("backToSettings")}
          </Link>
        }
      />
    </main>
  );
}

export default function MembersScreen() {
  const t = useT(membersMessages);
  const common = useT(sharingMessages);
  const { demo } = useRuntime();
  const { samples, pending, failed } = useSharingSamples();
  let body: ReactNode;
  if (pending) {
    body = (
      <main className="sh-primary" aria-busy="true">
        <h1 className="sr">{t("eyebrow")}</h1>
        <span className="sr">{common("loading")}</span>
        <Skeleton lines={6} />
      </main>
    );
  } else if (failed) {
    body = <Unavailable title={common("samplesFailedTitle")} body={common("samplesFailedBody")} />;
  } else if (demo && samples) {
    body = <MembersTable initial={samples.demoMembers(Date.now())} agentCount={samples.DEMO_AGENT_COUNT} />;
  } else {
    body = <Unavailable title={t("unavailableTitle")} body={t("unavailableBody")} />;
  }
  return <SettingsLayout>{body}</SettingsLayout>;
}
