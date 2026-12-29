import { RpcError, roomRequest } from "@dewee/core";
import { Button, Segmented } from "@dewee/ui";
import { useState } from "react";
import { useAvailability, useRuntime, useT } from "../../runtime";
import { collab } from "./messages";
import { useCurrentSession } from "./participants";
import { createdRoom, type Room, roomErrorCode } from "./wire";

type Outcome = "saved" | "settingsStale" | "settingsDenied" | "settingsInactive" | "settingsInvalid" | "settingsUnknown";

/** What a refused or unanswered change means. The server alone decides who may change a room. */
function outcomeOf(error: unknown): Outcome {
  const code = roomErrorCode(error);
  if (code === "version_conflict") return "settingsStale";
  if (code === "conflict") return "settingsInactive";
  if (code === "forbidden" || (error instanceof RpcError && error.code === "PERMISSION_DENIED")) return "settingsDenied";
  if (code === "invalid_request") return "settingsInvalid";
  return "settingsUnknown";
}

/** Name, topic and visibility of a room, for its owner and admins. */
export function RoomSettings({ room, reload }: { room: Room; reload: () => void }) {
  const t = useT(collab);
  const live = useAvailability("room-settings") === "live";
  const [outcome, setOutcome] = useState<Outcome>();
  return (
    <details>
      <summary className="s13">{t("settings")}</summary>
      {live ? (
        <div className="col">
          {/* A newer version of the room starts the fields again from what it says now. */}
          <Fields key={room.version} room={room} reload={reload} done={setOutcome} />
          {outcome && (
            <div className="small" role={outcome === "saved" ? "status" : "alert"}>
              {t(outcome)}
            </div>
          )}
        </div>
      ) : (
        <div className="small muted">{t("settingsOld")}</div>
      )}
    </details>
  );
}

function Fields({ room, reload, done }: { room: Room; reload: () => void; done: (outcome: Outcome | undefined) => void }) {
  const t = useT(collab);
  const { transport } = useRuntime();
  const current = useCurrentSession();
  const [name, setName] = useState(room.name);
  const [topic, setTopic] = useState(room.topic);
  const [visibility, setVisibility] = useState(room.visibility);
  const [busy, setBusy] = useState(false);
  const changes = {
    ...(name.trim() && name.trim() !== room.name ? { name: name.trim() } : {}),
    ...(topic !== room.topic ? { topic } : {}),
    ...(visibility !== room.visibility ? { visibility } : {}),
  };
  async function save() {
    if (busy || !current()) return;
    setBusy(true);
    done(undefined);
    try {
      createdRoom(await roomRequest(transport, "update", { room_id: room.id, expected_version: room.version, ...changes }), "room");
      if (current()) done("saved");
    } catch (error) {
      if (current()) done(outcomeOf(error));
    } finally {
      if (current()) {
        setBusy(false);
        reload();
      }
    }
  }
  return (
    <form
      className="col"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <label className="field">
        {t("title")}
        <input className="input" autoComplete="off" value={name} maxLength={160} required onChange={(e) => setName(e.target.value)} />
      </label>
      <label className="field">
        {t("topic")}
        <textarea className="input" rows={3} value={topic} maxLength={4096} onChange={(e) => setTopic(e.target.value)} />
      </label>
      <div className="col">
        <b className="small">{t("visibility")}</b>
        <Segmented
          kind="radio"
          label={t("visibility")}
          value={visibility}
          onChange={setVisibility}
          options={[
            { value: "private", label: t("visibilityPrivate") },
            { value: "workspace", label: t("visibilityWorkspace") },
          ]}
        />
        <div className="small muted">{t("visibilityHint")}</div>
      </div>
      <Button type="submit" variant="primary" disabled={busy || !name.trim() || !Object.keys(changes).length}>
        {t(busy ? "busy" : "save")}
      </Button>
    </form>
  );
}
