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
          <Fields room={room} reload={reload} done={setOutcome} refused={outcome === "settingsStale"} />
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

type Draft = Pick<Room, "name" | "topic" | "visibility">;
type Edits = { [K in keyof Draft]?: { value: Draft[K]; was: Draft[K] } };
const fields = ["name", "topic", "visibility"] as const;

/** The typed fields the room does not say already. */
function unmet(edits: Edits, room: Room): Edits {
  const left = { ...edits };
  for (const field of fields) if (left[field]?.value.trim() === room[field].trim()) delete left[field];
  return left;
}

function Fields({
  room,
  reload,
  done,
  refused,
}: {
  room: Room;
  reload: () => void;
  done: (outcome: Outcome | undefined) => void;
  /** The refusal already says the room changed. */
  refused: boolean;
}) {
  const t = useT(collab);
  const { transport } = useRuntime();
  const current = useCurrentSession();
  // Only typed fields are held, each with the value it was typed over. Untouched ones follow the room.
  const [edits, setEdits] = useState<Edits>({});
  const [seen, setSeen] = useState(room.version);
  const [busy, setBusy] = useState(false);
  if (seen !== room.version) {
    setSeen(room.version);
    setEdits((previous) => unmet(previous, room));
  }
  const edit = <K extends keyof Draft>(field: K, value: Draft[K]) =>
    setEdits((previous) => {
      const next = { ...previous, [field]: { value, was: previous[field]?.was ?? room[field] } };
      // Typed back to what the room says, the field follows the room again.
      if (value === room[field]) delete next[field];
      return next;
    });
  const name = edits.name?.value ?? room.name;
  const topic = edits.topic?.value ?? room.topic;
  const visibility = edits.visibility?.value ?? room.visibility;
  const movedUnderneath = fields.some((field) => edits[field] && edits[field].was !== room[field]);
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
        <input className="input" autoComplete="off" value={name} maxLength={160} required onChange={(e) => edit("name", e.target.value)} />
      </label>
      <label className="field">
        {t("topic")}
        <textarea className="input" rows={3} value={topic} maxLength={4096} onChange={(e) => edit("topic", e.target.value)} />
      </label>
      <div className="col">
        <b className="small">{t("visibility")}</b>
        <Segmented
          kind="radio"
          label={t("visibility")}
          value={visibility}
          onChange={(value) => edit("visibility", value)}
          options={[
            { value: "private", label: t("visibilityPrivate") },
            { value: "workspace", label: t("visibilityWorkspace") },
          ]}
        />
        <div className="small muted">{t("visibilityHint")}</div>
      </div>
      {movedUnderneath && !refused && (
        <div className="small" role="alert">
          {t("settingsStale")}
        </div>
      )}
      <Button type="submit" variant="primary" disabled={busy || !name.trim() || !Object.keys(changes).length}>
        {t(busy ? "busy" : "save")}
      </Button>
    </form>
  );
}
