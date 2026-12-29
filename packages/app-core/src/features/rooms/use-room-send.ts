import { roomRequest } from "@dewee/core";
import { useEffect, useRef, useState } from "react";
import { useRuntime } from "../../runtime";
import { sendFailure } from "../conversation/errors";
import type { Envelope, Outcome } from "./draft";
import type { Feed } from "./feed";
import { useCurrentSession } from "./participants";
import { messagesPage, type RoomMessage, roomErrorCode, sentMessage } from "./wire";

function envelope(room_id: string, body_md: string, recipients: string[], reply?: string): Envelope {
  return {
    room_id,
    body_md,
    client_message_id: crypto.randomUUID(),
    ...(recipients.length ? { visibility: "addressed_private", recipient_user_ids: recipients } : { visibility: "public" }),
    ...(reply ? { reply_to_message_id: reply } : {}),
  };
}

type Ending = { outcome: Outcome; message?: RoomMessage };

/** Sends on their way, by message key, so a composer opened meanwhile hears how they end. */
const flights = new Map<string, Promise<Ending>>();

export function useRoomSend(
  feed: Feed,
  self: string,
  setText: (text: string) => void,
  cancel: () => void,
  refresh: (action?: "sync" | "reset") => void,
  kept: {
    pending?: Envelope;
    conflict?: boolean;
    refused?: boolean;
    drop(): void;
    hold(pending: Envelope): void;
    settle(id: string, outcome: Outcome): void;
  },
  /** Told the stored message before the composer is cleared, which may be before the feed has it. */
  onSent?: (message: RoomMessage) => void,
) {
  const { transport } = useRuntime();
  const [busy, setBusy] = useState(() => !!kept.pending && flights.has(kept.pending.client_message_id));
  const [uncertain, setUncertain] = useState<Envelope | undefined>(kept.pending);
  const [conflict, setConflict] = useState(!!kept.conflict);
  /** The send on its way, which outlives the composer if the person looks elsewhere meanwhile. */
  const inflight = useRef<Envelope | undefined>(undefined);
  const [failed, setFailed] = useState(!!kept.refused);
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
    kept.drop();
  };
  const arrived =
    !conflict && uncertain
      ? feed.messages.find((m) => m.kind === "human" && m.client === uncertain.client_message_id && m.user === self)
      : undefined;
  // biome-ignore lint/correctness/useExhaustiveDependencies: clears once, when the message is first seen in the feed
  useEffect(() => {
    if (arrived) {
      onSent?.(arrived);
      clear();
    }
  }, [arrived]);
  // A composer opened while this send is still on its way follows it to its end.
  // biome-ignore lint/correctness/useExhaustiveDependencies: joins the send that was pending when this composer opened
  useEffect(() => {
    const flight = kept.pending && flights.get(kept.pending.client_message_id);
    if (!flight) return;
    void flight.then(({ outcome, message }) => {
      if (!current()) return;
      setBusy(false);
      if (outcome === "sent") {
        if (message) onSent?.(message);
        clear();
        refresh();
      } else if (outcome === "refused") {
        setUncertain(undefined);
        setFailed(true);
      } else if (outcome === "conflict") setConflict(true);
    });
  }, []);

  async function submit(text: string, recipients: string[], reply?: string) {
    if (!current() || busy || wait || conflict) return;
    // Freeze the whole payload, including the audience and reply target. Navigating into a thread must not retarget a retry.
    const params = uncertain ?? envelope(feed.room.id, text, recipients, reply);
    const { room_id, client_message_id } = params;
    inflight.current = params;
    kept.hold(params);
    setBusy(true);
    setFailed(false);
    let outcome: Outcome = "unknown";
    let stored: RoomMessage | undefined;
    let done: (ending: Ending) => void = () => {};
    flights.set(
      client_message_id,
      new Promise<Ending>((resolve) => {
        done = resolve;
      }),
    );
    try {
      if (uncertain) {
        const page = messagesPage(await roomRequest(transport, "messages", { room_id }, { fresh: true }), room_id);
        if (!current()) return;
        if (page.epoch !== feed.room.epoch) {
          refresh("reset");
          return;
        }
        stored = page.messages.find((m) => m.kind === "human" && m.client === client_message_id && m.user === self);
        if (stored) {
          outcome = "sent";
          onSent?.(stored);
          clear();
          refresh();
          return;
        }
      }
      stored = sentMessage(await roomRequest(transport, "send", params), room_id, client_message_id);
      outcome = "sent";
      if (current()) {
        onSent?.(stored);
        clear();
        refresh();
      }
    } catch (error) {
      const code = roomErrorCode(error);
      const result = sendFailure(error, transport.state());
      if (code === "idempotency_conflict") outcome = "conflict";
      // A retry that is refused says nothing about the first attempt, which stays unconfirmed.
      else if (result.delivery === "failed" && !uncertain) outcome = "refused";
      if (!current()) return;
      if (outcome === "conflict") {
        // The server has a different payload for this key. Never retry this send as a different message.
        setConflict(true);
        setUncertain(params);
        refresh();
        return;
      }
      if (result.retryAfterMs) setWait(result.retryAfterMs);
      if (result.delivery === "unknown" || uncertain) setUncertain(params);
      else setFailed(true);
      if (["denied", "not-found", "not-member", "signed-out"].includes(result.refused ?? "")) refresh("reset");
      else refresh();
    } finally {
      kept.settle(client_message_id, outcome);
      flights.delete(client_message_id);
      done({ outcome, message: stored });
      inflight.current = undefined;
      setBusy(false);
    }
  }
  return { busy, conflict, uncertain, inflight, failed, wait, clear, submit, setFailed };
}
