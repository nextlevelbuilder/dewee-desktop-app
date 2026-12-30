/**
 * What a native room composer keeps when the person looks elsewhere: the words together with
 * who may read them, what they answer and any send still unconfirmed. Text is never kept
 * without its audience. It lives in the shared draft store, saved on the device where drafts are.
 */
export type Envelope = {
  room_id: string;
  body_md: string;
  client_message_id: string;
  visibility: string;
  recipient_user_ids?: string[];
  reply_to_message_id?: string;
};
export interface RoomDraft {
  text: string;
  restricted: boolean;
  recipients: string[];
  reply?: string;
  /** A send whose outcome is unknown: retried only after checking, under the same key. */
  pending?: Envelope;
  conflict?: boolean;
  /** The server did not take these words and they were not edited since: the composer says so. */
  refused?: boolean;
}

/** How a send ended: stored, definitely not accepted, refused as a different payload, or unknown. */
export type Outcome = "sent" | "refused" | "conflict" | "unknown";

/**
 * The kept draft once a send has ended, even with its composer gone: a stored message is
 * dropped, and words the server did not take become editable again with their audience.
 */
export function settled(draft: RoomDraft, outcome: Exclude<Outcome, "unknown">): RoomDraft {
  if (outcome === "sent") return { text: "", restricted: false, recipients: [] };
  if (outcome === "conflict") return { ...draft, conflict: true };
  return { ...draft, pending: undefined, conflict: false, refused: true };
}

export const encodeDraft = (draft: RoomDraft): string => (draft.text || draft.pending ? JSON.stringify(draft) : "");

/** A draft only this module wrote; anything unreadable counts as none. */
export function decodeDraft(stored: string): RoomDraft {
  if (stored) {
    try {
      const d = JSON.parse(stored) as RoomDraft;
      if (typeof d.text === "string" && Array.isArray(d.recipients)) return d;
    } catch {
      // Fall through to an empty draft.
    }
  }
  return { text: "", restricted: false, recipients: [] };
}
