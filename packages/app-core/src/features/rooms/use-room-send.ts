import { roomRequest } from "@dewee/core";
import { useEffect, useState } from "react";
import { useRuntime } from "../../runtime";
import { sendFailure } from "../conversation/errors";
import type { Feed } from "./feed";
import { useCurrentSession } from "./participants";
import { messagesPage, roomErrorCode, sentMessage } from "./wire";

function envelope(room_id: string, body_md: string, recipients: string[], reply?: string) {
  return {
    room_id,
    body_md,
    client_message_id: crypto.randomUUID(),
    ...(recipients.length ? { visibility: "addressed_private", recipient_user_ids: recipients } : { visibility: "public" }),
    ...(reply ? { reply_to_message_id: reply } : {}),
  };
}

export function useRoomSend(
  feed: Feed,
  self: string,
  setText: (text: string) => void,
  cancel: () => void,
  refresh: (action?: "sync" | "reset") => void,
) {
  const { transport } = useRuntime();
  const [busy, setBusy] = useState(false);
  const [uncertain, setUncertain] = useState<ReturnType<typeof envelope>>();
  const [conflict, setConflict] = useState(false);
  const [failed, setFailed] = useState(false);
  const [wait, setWait] = useState(0);
  const current = useCurrentSession();
  useEffect(() => {
    if (!wait) return;
    const timer = setTimeout(() => setWait(0), wait);
    return () => clearTimeout(timer);
  }, [wait]);
  const clear = () => {
    setText("");
    setConflict(false);
    setFailed(false);
    setUncertain(undefined);
    cancel();
  };
  const arrived =
    !conflict && uncertain && feed.messages.some((m) => m.kind === "human" && m.client === uncertain.client_message_id && m.user === self);
  useEffect(() => {
    if (arrived) {
      setText("");
      setUncertain(undefined);
      cancel();
    }
  }, [arrived, cancel, setText]);

  async function submit(text: string, recipients: string[], reply?: string) {
    if (!current() || busy || wait || conflict) return;
    // Freeze the whole payload, including the audience and reply target. Navigating into a thread must not retarget a retry.
    const params = uncertain ?? envelope(feed.room.id, text, recipients, reply);
    const { room_id, client_message_id } = params;
    setBusy(true);
    setFailed(false);
    try {
      if (uncertain) {
        const page = messagesPage(await roomRequest(transport, "messages", { room_id }, { fresh: true }), room_id);
        if (!current()) return;
        if (page.epoch !== feed.room.epoch) {
          refresh("reset");
          return;
        }
        if (page.messages.some((m) => m.kind === "human" && m.client === client_message_id && m.user === self)) {
          clear();
          refresh();
          return;
        }
      }
      sentMessage(await roomRequest(transport, "send", params), room_id, client_message_id);
      if (current()) {
        clear();
        refresh();
      }
    } catch (error) {
      if (!current()) return;
      const code = roomErrorCode(error);
      if (code === "idempotency_conflict") {
        // The server has a different payload for this key. Never retry this send as a different message.
        setConflict(true);
        setUncertain(params);
        refresh();
        return;
      }
      const result = sendFailure(error, transport.state());
      if (result.retryAfterMs) setWait(result.retryAfterMs);
      if (result.delivery === "unknown" || uncertain) setUncertain(params);
      else setFailed(true);
      if (["denied", "not-found", "not-member", "signed-out"].includes(result.refused ?? "")) refresh("reset");
      else refresh();
    } finally {
      setBusy(false);
    }
  }
  return { busy, conflict, uncertain, failed, wait, clear, submit, setFailed };
}
