import { roomRequest } from "@dewee/core";
import { Button } from "@dewee/ui";
import { useState } from "react";
import { Link, useLocation } from "react-router";
import { useRuntime, useT } from "../../runtime";
import { useConversationScope } from "../conversation/scope";
import { reviewLinkState } from "../work/return-path";
import { collab } from "./messages";
import { useCurrentSession } from "./participants";
import { confirmed, type RoomMessage, roomErrorCode } from "./wire";

interface Props {
  roomId: string;
  message: RoomMessage;
  accepted: boolean;
  refresh: (action: "sync" | "reset") => void;
}

/** Native agent tasks and their interaction cases belong only to the requester. */
export function ResultActions({ roomId, message, accepted, refresh }: Props) {
  const { transport } = useRuntime();
  const t = useT(collab);
  const scope = useConversationScope();
  const { pathname, search } = useLocation();
  const current = useCurrentSession();
  const [state, setState] = useState<"pending" | "sent" | "failed">();
  if (!message.private || message.kind !== "agent") return null;
  const accept = async () => {
    if (!current() || !message.task || state === "pending" || state === "sent") return;
    setState("pending");
    try {
      confirmed(await roomRequest(transport, "accept", { room_id: roomId, task_id: message.task }));
      if (!current()) return;
      setState("sent");
      refresh("sync");
    } catch (error) {
      if (!current()) return;
      setState("failed");
      refresh(["forbidden", "not_found"].includes(roomErrorCode(error) ?? "") ? "reset" : "sync");
    }
  };
  return (
    <>
      {message.task && message.phase === "completed" && !accepted && state !== "sent" && (
        <>
          <Button small disabled={state === "pending"} onClick={accept}>
            {t("accept")}
          </Button>
          {state === "failed" && (
            <span className="small" role="alert">
              {t("acceptError")}
            </span>
          )}
        </>
      )}
      {message.approval && (
        <Link
          className="btn btn-sm"
          to={`/inbox?from=${encodeURIComponent(pathname + search)}`}
          state={{ ...reviewLinkState(scope), openCase: message.approval }}
        >
          {t("approval")}
        </Link>
      )}
      {message.task && (
        <Link className="btn btn-sm" to={`/tasks/${message.task}`}>
          {t("task")}
        </Link>
      )}
      {message.trace && (
        <Link className="btn-g btn-sm" to={`/audit/${message.trace}`}>
          {t("trace")}
        </Link>
      )}
    </>
  );
}
