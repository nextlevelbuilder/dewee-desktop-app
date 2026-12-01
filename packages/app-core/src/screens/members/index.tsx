import { Button, StateNotice } from "@dewee/ui";
import { useCallback, useMemo, useReducer, useState } from "react";
import { Link } from "react-router";
import { DEMO_AGENT_COUNT, demoMembers } from "../../features/sharing/demo";
import { type AssignableRole, canManageMembers, type Member, memberLabel, membersReducer } from "../../features/sharing/members";
import { sharingMessages } from "../../features/sharing/messages";
import { LocalDemoBadge, SettingsLayout } from "../../features/sharing/parts";
import { useRuntime, useT } from "../../runtime";
import { useSession } from "../../shell/session";
import { InviteDialog, RemoveDialog, RoleDialog } from "./member-dialogs";
import { MemberRow } from "./member-row";
import { membersMessages } from "./messages";

type Pending = { kind: "role"; member: Member; role: AssignableRole } | { kind: "remove"; member: Member } | { kind: "invite" } | null;

function MembersTable() {
  const t = useT(membersMessages);
  const common = useT(sharingMessages);
  const session = useSession();
  const [members, dispatch] = useReducer(membersReducer, undefined, () => demoMembers());
  const [pending, setPending] = useState<Pending>(null);
  const [notice, setNotice] = useState("");
  const close = useCallback(() => setPending(null), []);
  const workspace = session.workspace?.name ?? "";
  const actorRole = members.find((m) => m.id === session.user?.id && m.status === "active")?.role;
  const people = useMemo(() => members.filter((m) => m.status !== "removed").length, [members]);
  const at = () => new Date();
  const base = { workspace, members, actorRole, onCancel: close };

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
            <span className="em">{t("agents", { count: DEMO_AGENT_COUNT })}</span>
          </h1>
        </div>
        <Button variant="primary" disabled={!canManageMembers(actorRole)} onClick={() => setPending({ kind: "invite" })}>
          {t("invite")}
        </Button>
      </div>
      <div className="tile-band thin" aria-hidden="true" />
      {!canManageMembers(actorRole) && <StateNotice title={t("readOnly")} />}
      <div className="small muted">{common("demoLocal")}</div>
      <div className="sr" role="status">
        {notice}
      </div>
      <div className="card" style={{ overflowX: "auto" }}>
        <table className="tbl" style={{ minWidth: 520 }} aria-label={t("tableLabel")}>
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
                onResend={(member) => {
                  dispatch({ type: "resend", actorRole, id: member.id, at: at() });
                  setNotice(t("done_resend", { email: member.email }));
                }}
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
          onConfirm={() => {
            dispatch({ type: "set-role", actorRole, id: pending.member.id, role: pending.role });
            setNotice(t("done_role", { name: memberLabel(pending.member), role: t(`role_${pending.role}`) }));
            close();
          }}
        />
      )}
      {pending?.kind === "remove" && (
        <RemoveDialog
          {...base}
          member={pending.member}
          onConfirm={() => {
            dispatch({ type: "remove", actorRole, id: pending.member.id, at: at() });
            setNotice(t("done_remove", { name: memberLabel(pending.member) }));
            close();
          }}
        />
      )}
      {pending?.kind === "invite" && (
        <InviteDialog
          {...base}
          onConfirm={(email, role) => {
            dispatch({ type: "invite", actorRole, email, role, at: at() });
            setNotice(t("done_invite", { email }));
            close();
          }}
        />
      )}
    </main>
  );
}

export default function MembersScreen() {
  const t = useT(membersMessages);
  const { demo } = useRuntime();
  return (
    <SettingsLayout>
      {demo ? (
        <MembersTable />
      ) : (
        <main className="sh-primary">
          <h1 className="sr">{t("eyebrow")}</h1>
          <StateNotice
            title={t("unavailableTitle")}
            body={t("unavailableBody")}
            action={
              <Link className="btn" to="/settings">
                {t("backToSettings")}
              </Link>
            }
          />
        </main>
      )}
    </SettingsLayout>
  );
}
