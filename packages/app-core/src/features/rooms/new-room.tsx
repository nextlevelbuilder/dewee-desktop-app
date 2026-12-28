import { roomRequest } from "@dewee/core";
import { Icon, Skeleton } from "@dewee/ui";
import { useState } from "react";
import { Link, useNavigate } from "react-router";
import { useAvailability, useConnectionState, useRuntime, useT } from "../../runtime";
import { sendFailure } from "../conversation/errors";
import { ListFailure } from "../conversation/room-sidebar";
import { goBack } from "../conversation/ui-helpers";
import { useRoomDirectory } from "./directory";
import { collab } from "./messages";
import { emptyInvites, invite, Participants, useCurrentSession } from "./participants";
import { createdRoom } from "./wire";
import "./rooms.css";

export function NativeRoomForm({ direct = false }: { direct?: boolean }) {
  const t = useT(collab);
  const navigate = useNavigate();
  const { transport } = useRuntime();
  const online = useConnectionState() === "connected";
  const agentsOn = useAvailability("room-agents") === "live";
  const directory = useRoomDirectory();
  const [name, setName] = useState("");
  const [selected, change] = useState(emptyInvites);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<"failed" | "unknown">();
  const current = useCurrentSession();
  const ready =
    directory.data &&
    selected.people.every((id) => directory.data?.people.has(id)) &&
    (direct ? selected.people.length === 1 : !!name.trim() && (!selected.agents.length || agentsOn));
  async function submit() {
    if (!current() || busy || !ready || !online || error === "unknown") return;
    setBusy(true);
    setError(undefined);
    try {
      const id = direct
        ? createdRoom(await roomRequest(transport, "dm", { user_id: selected.people[0] }), "dm")
        : createdRoom(await roomRequest(transport, "create", { name: name.trim(), visibility: "private" }), "room");
      let partial = false;
      if (!direct) {
        try {
          await invite(transport, id, selected, current);
        } catch {
          partial = true;
        }
      }
      if (current()) navigate(`/${direct ? "dm" : "rooms"}/${id}`, { replace: true, state: { partial } });
    } catch (err) {
      setError(sendFailure(err, transport.state()).delivery === "unknown" ? "unknown" : "failed");
    } finally {
      setBusy(false);
    }
  }
  return (
    <main className="main nr-form">
      <form
        className="card float pad col"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <div className="row">
          <h1 className="h2 grow">{t(direct ? "newDirect" : "newGroup")}</h1>
          <button type="button" className="btn-g" aria-label={t("close")} onClick={() => goBack(navigate, "/chat")} disabled={busy}>
            <Icon name="close" size={18} />
          </button>
        </div>
        {!direct && (
          <>
            <label className="field">
              {t("title")}
              <input
                className="input"
                autoComplete="off"
                value={name}
                maxLength={160}
                required
                placeholder={t("placeholder")}
                onChange={(e) => setName(e.target.value)}
              />
            </label>
            <div className="small muted">{t("privateRoom")}</div>
          </>
        )}
        {directory.isError ? (
          <ListFailure
            generic={t("directoryError")}
            error={directory.error}
            onRetry={() => void directory.refetch()}
            busy={directory.isFetching}
          />
        ) : directory.data ? (
          <fieldset className="nr-options col" disabled={busy || error === "unknown"}>
            <Participants directory={directory.data} direct={direct} selected={selected} change={change} />
          </fieldset>
        ) : (
          <Skeleton lines={4} />
        )}
        {error && (
          <div className="small" role="alert">
            {t(error)}
          </div>
        )}
        {!online && (
          <div className="small muted" role="status">
            {t("offline")}
          </div>
        )}
        <div className="row wrap">
          <Link className="btn-g" to="/chat">
            {t("back")}
          </Link>
          <span className="grow" />
          <button type="submit" className="btn-p" disabled={!ready || busy || !online || error === "unknown"}>
            {t(busy ? "busy" : direct ? "direct" : "newGroup")}
          </button>
        </div>
      </form>
    </main>
  );
}
