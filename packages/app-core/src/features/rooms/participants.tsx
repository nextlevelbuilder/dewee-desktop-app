import { roomRequest, type Transport } from "@dewee/core";
import { Avatar, Skeleton } from "@dewee/ui";
import { useEffect, useRef, useState } from "react";
import { useAvailability, useT } from "../../runtime";
import { useSession } from "../../shell/session";
import { ListFailure } from "../conversation/room-sidebar";
import { scopeOf, useConversationScope } from "../conversation/scope";
import { filterMatches } from "../conversation/sidebar-filter";
import { useAgents } from "../conversation/use-directory";
import { collab } from "./messages";
import { confirmed, type Details, type Directory, type Named, type Role } from "./wire";

export interface Invites {
  people: string[];
  agents: string[];
}
export const emptyInvites: Invites = { people: [], agents: [] };

/** A batch never continues in a new workspace or after leaving the room. */
export function useCurrentSession() {
  const scope = useConversationScope();
  const ref = useRef(false);
  useEffect(() => {
    ref.current = true;
    return () => {
      ref.current = false;
    };
  }, []);
  return () => {
    const session = useSession.getState();
    return ref.current && scope === scopeOf(session) && !session.switchingTo && !session.workspaceUnconfirmed && !session.signingOut;
  };
}

export async function invite(transport: Transport, id: string, chosen: Invites, current: () => boolean, role: Role = "member") {
  for (const user_id of chosen.people) {
    if (!current()) return;
    confirmed(await roomRequest(transport, "add_member", { room_id: id, user_id, role }));
  }
  for (const agent_key of chosen.agents) {
    if (!current()) return;
    confirmed(await roomRequest(transport, "add_agent", { room_id: id, agent_key }));
  }
}

export function Picker({
  options,
  selected,
  onChange,
  label,
  single = false,
  agents = false,
}: {
  options: Named[];
  selected: string[];
  onChange: (ids: string[]) => void;
  label: string;
  single?: boolean;
  agents?: boolean;
}) {
  const t = useT(collab);
  const [query, setQuery] = useState("");
  const listed = options.filter((o) => !query || filterMatches(o.name, query));
  return (
    <fieldset className="nr-picker col">
      <legend className="s13">
        {label} {selected.length > 0 && `(${selected.length})`}
      </legend>
      <input
        type="search"
        autoComplete="off"
        className="input"
        placeholder={t("lookup")}
        aria-label={`${t("lookup")} · ${label}`}
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") e.preventDefault();
        }}
      />
      <div className="nr-results">
        {!listed.length && <div className="small muted">{t("empty")}</div>}
        {listed.map((o) => {
          const checked = selected.includes(o.id);
          return (
            <label key={o.id} className={checked ? "list-i on" : "list-i"}>
              <input
                type={single ? "radio" : "checkbox"}
                name={single ? "recipient" : undefined}
                checked={checked}
                onChange={() => onChange(single ? [o.id] : checked ? selected.filter((id) => id !== o.id) : [...selected, o.id])}
              />
              <Avatar small kind={agents ? "agent" : undefined} name={o.name} />
              <span className="grow">{o.name}</span>
            </label>
          );
        })}
      </div>
    </fieldset>
  );
}

export function Participants({
  directory,
  details,
  direct,
  selected,
  change,
}: {
  directory: Directory;
  details?: Details;
  direct?: boolean;
  selected: Invites;
  change: (v: Invites) => void;
}) {
  const t = useT(collab);
  const agentsOn = useAvailability("room-agents") === "live" && !direct;
  const agents = useAgents(agentsOn);
  const people = Array.from(directory.people, ([id, name]) => ({ id, name })).filter(
    (o) => o.id !== directory.self && !details?.members.some((m) => m.id === o.id),
  );
  return (
    <>
      <Picker
        options={people}
        selected={selected.people}
        onChange={(people) => change({ ...selected, people })}
        single={direct}
        label={t("people")}
      />
      {directory.truncated && <span className="small muted">{t("truncated")}</span>}
      {agentsOn ? (
        agents.isPending ? (
          <Skeleton lines={2} />
        ) : agents.isError ? (
          <ListFailure error={agents.error} generic={t("unavailable")} onRetry={() => void agents.refetch()} busy={agents.isFetching} />
        ) : (
          <Picker
            agents
            options={agents.data.filter((o) => !details?.agents.some((m) => m.id === o.id))}
            selected={selected.agents}
            onChange={(agents) => change({ ...selected, agents })}
            label={t("agents")}
          />
        )
      ) : (
        !direct && <p className="small muted">{t("unavailable")}</p>
      )}
    </>
  );
}
