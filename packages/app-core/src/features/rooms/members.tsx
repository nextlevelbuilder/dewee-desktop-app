import { roomRequest } from "@dewee/core";
import { Avatar, Button, Icon, Segmented } from "@dewee/ui";
import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router";
import { useAvailability, useRuntime, useT } from "../../runtime";
import { usePanelEscape } from "../conversation/inspector";
import { convMessages } from "../conversation/messages";
import { collab } from "./messages";
import { emptyInvites, invite, Participants, useCurrentSession } from "./participants";
import { RoomSettings } from "./settings";
import { confirmed, createdRoom, type Details, type Directory, type History, histories, type Role, roles } from "./wire";

function HistoryPicker({ label, value, change }: { label: string; value: History; change: (next: History) => void }) {
  const t = useT(collab);
  return (
    <div className="col">
      <b className="small">{label}</b>
      <Segmented
        kind="radio"
        label={label}
        value={value}
        onChange={change}
        options={histories.map((value) => ({ value, label: t(value) }))}
      />
    </div>
  );
}

interface Removal {
  agent: boolean;
  id: string;
  name: string;
}

export function Members({
  details,
  directory,
  close,
  refresh,
  reload,
}: {
  details: Details;
  directory: Directory;
  close: () => void;
  refresh: (error: boolean) => void;
  /** Reads the room again while the panel stays open. */
  reload: () => void;
}) {
  const t = useT(collab);
  const tc = useT(convMessages);
  const { transport } = useRuntime();
  const agentsOn = useAvailability("room-agents") === "live";
  const { members, agents, room } = details;
  const owner = room.role === "owner";
  const manage = room.active && (owner || room.role === "admin");
  const [selected, change] = useState(emptyInvites);
  // Only what was picked here is held; the rest, and the version sent, follow the room as it is now.
  const [pickedFirst, setFirst] = useState<History>();
  const [pickedReturning, setReturning] = useState<History>();
  const first = pickedFirst ?? room.first;
  const returning = pickedReturning ?? room.returning;
  const [role, setRole] = useState<Role>("member");
  const [target, setTarget] = useState("");
  const [history, setHistory] = useState<History>("none");
  const [removal, remove] = useState<Removal>();
  const [busy, setBusy] = useState(false);
  const navigate = useNavigate();
  const current = useCurrentSession();
  const room_id = room.id;
  const leaving = removal && !removal.agent && removal.id === directory.self;
  async function apply(act: () => Promise<unknown>, leave = false) {
    if (busy || !current()) return;
    setBusy(true);
    try {
      await act();
      if (!current()) return;
      if (leave) navigate("/chat", { replace: true });
      else refresh(false);
    } catch {
      if (current()) refresh(true);
    } finally {
      setBusy(false);
    }
  }
  const kick = (person: Removal) => (
    <Button small variant="ghost" aria-label={t("remove", { name: person.name })} onClick={() => remove(person)}>
      <Icon name="close" size={16} />
    </Button>
  );
  const dismiss = () => {
    if (!busy) {
      if (removal) remove(undefined);
      else close();
    }
  };
  // Focus comes into the panel when it opens, which may cover what was pressed, and follows a
  // removal to its confirmation and back. A tab that was pressed keeps the focus it has.
  const box = useRef<HTMLFieldSetElement>(null);
  useEffect(() => {
    if (!removal && document.activeElement?.getAttribute("role") === "tab") return;
    const to = removal
      ? box.current?.querySelector<HTMLElement>("[data-confirm] button")
      : box.current?.closest("aside")?.querySelector<HTMLElement>("[data-inspector-close]");
    to?.focus();
  }, [removal]);
  const people = members.map((m) => ({ ...m, name: directory.people.get(m.id) ?? tc("unknownMember") }));
  const leaveAllowed = !owner || members.filter((m) => m.role === "owner").length > 1;
  // Escape steps back from a removal first; typed words are never thrown away by it.
  usePanelEscape(dismiss, true);
  const eligible =
    selected.people.length + selected.agents.length > 0 &&
    (agentsOn || !selected.agents.length) &&
    selected.people.every((id) => directory.people.has(id));
  return (
    <fieldset ref={box} disabled={busy} className="nr-options nr-members col">
      {removal && <h3 className="h3">{leaving ? t("leave") : t("remove", { name: removal.name })}</h3>}
      {removal ? (
        <div className="col">
          <p>{leaving ? t("leaveBody", { name: room.name }) : t("removeBody", { name: removal.name })}</p>
          <div className="row wrap" data-confirm="">
            <Button onClick={dismiss}>{t("cancel")}</Button>
            <Button
              variant="danger"
              onClick={() =>
                void apply(
                  async () =>
                    confirmed(
                      removal.agent
                        ? await roomRequest(transport, "remove_agent", { room_id, agent_key: removal.id })
                        : await roomRequest(transport, "remove_member", { room_id, user_id: removal.id }),
                    ),
                  leaving,
                )
              }
            >
              {leaving ? t("leave") : t("remove", { name: removal.name })}
            </Button>
          </div>
        </div>
      ) : (
        <>
          <div className="col">
            {people.map((m) => (
              <div key={m.id} className="col">
                <div className="row wrap s13">
                  <Avatar small name={m.name} />
                  <b className="grow">{m.name}</b>
                  <span className="small muted">{t(m.role)}</span>
                  {manage && m.id !== directory.self && owner && (
                    <Button
                      small
                      aria-label={t("updateHistory", { name: m.name })}
                      onClick={() => {
                        setTarget(target === m.id ? "" : m.id);
                        setHistory("none");
                      }}
                    >
                      {t("history")}
                    </Button>
                  )}
                  {manage && m.id !== directory.self && (owner || !["owner", "admin"].includes(m.role)) && kick({ ...m, agent: false })}
                </div>
                {target === m.id && (
                  <div className="card pad col">
                    <HistoryPicker label={t("updateHistory", { name: m.name })} value={history} change={setHistory} />
                    <Button
                      onClick={() =>
                        void apply(async () => confirmed(await roomRequest(transport, "history", { room_id, user_id: m.id, history })))
                      }
                    >
                      {t("apply")}
                    </Button>
                  </div>
                )}
              </div>
            ))}
            {agents.map((a) => (
              <div className="row s13" key={a.id}>
                <Avatar name={a.name} small kind="agent" />
                <b className="grow">{a.name}</b>
                <span className="tag">{tc("agentTag")}</span>
                {manage && kick({ ...a, agent: true })}
              </div>
            ))}
          </div>
          {manage && <RoomSettings room={room} reload={reload} />}
          {manage && (
            <details>
              <summary className="s13">{t("add")}</summary>
              <div className="col">
                <Participants directory={directory} details={details} selected={selected} change={change} />
                {!!selected.people.length && (
                  <Segmented
                    kind="radio"
                    label={t("role")}
                    value={role}
                    onChange={setRole}
                    options={roles.filter((v) => owner || !["owner", "admin"].includes(v)).map((value) => ({ value, label: t(value) }))}
                  />
                )}
                <Button
                  variant="primary"
                  disabled={!eligible}
                  onClick={() => void apply(() => invite(transport, room.id, selected, current, role))}
                >
                  {t("add")}
                </Button>
              </div>
            </details>
          )}
          {owner && manage && (
            <details>
              <summary className="s13">{t("defaults")}</summary>
              <div className="col">
                <HistoryPicker label={t("first")} value={first} change={setFirst} />
                <HistoryPicker label={t("returning")} value={returning} change={setReturning} />
                <Button
                  disabled={first === room.first && returning === room.returning}
                  onClick={() =>
                    void apply(async () =>
                      createdRoom(
                        await roomRequest(transport, "defaults", {
                          room_id,
                          new_member_history: first,
                          returning_member_history: returning,
                          expected_version: room.version,
                        }),
                        "room",
                      ),
                    )
                  }
                >
                  {t("apply")}
                </Button>
              </div>
            </details>
          )}
          {leaveAllowed && (
            <Button variant="danger" onClick={() => remove({ id: directory.self, agent: false, name: room.name })}>
              {t("leave")}
            </Button>
          )}
        </>
      )}
      {busy && (
        <div role="status" className="small">
          {t("busy")}
        </div>
      )}
    </fieldset>
  );
}
