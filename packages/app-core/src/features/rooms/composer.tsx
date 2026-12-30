import { Button, formatShortcut, Icon, spokenShortcut } from "@dewee/ui";
import { useEffect, useRef, useState } from "react";
import { useAvailability, useRuntime, useT } from "../../runtime";
import { isComposingKey } from "../../shared/composing-key";
import { useSession } from "../../shell/session";
import { bindingMatches, COMPOSER_SHORTCUTS } from "../../shell/shortcut-registry";
import { applyEdit, type Format, formatEdit, type Refusal, refusalOf } from "../conversation/composer-format";
import { DraftNotSaved } from "../conversation/draft-not-saved";
import { adoptDraft, onDraftRestored, onDraftsDiscarded, peekDraft, writeDraft } from "../conversation/drafts";
import { FormatToolbar } from "../conversation/format-toolbar";
import { convMessages } from "../conversation/messages";
import { scopeOf, useConversationScope } from "../conversation/scope";
import { useSignedOutCheck, useVerifiedKey } from "../conversation/verified-key";
import { decodeDraft, type Envelope, encodeDraft, type Outcome, type RoomDraft, settled } from "./draft";
import type { Feed } from "./feed";
import { collab } from "./messages";
import { Picker } from "./participants";
import { useRoomSend } from "./use-room-send";
import type { Directory, RoomMessage } from "./wire";

const REFUSED_COPY = {
  noText: "formatNoText",
  code: "formatInCode",
  cutBlock: "formatCutBlock",
  listBlock: "formatListBlock",
  linkSpan: "formatLinkSpan",
  linkBrackets: "formatLinkBrackets",
  marks: "formatMarks",
} as const satisfies Record<Refusal, keyof (typeof convMessages)["en"]>;

interface Props {
  feed: Feed;
  directory: Directory;
  name: string;
  offline: boolean;
  /** The message being answered: its id, and itself when it is loaded. */
  replyId?: string;
  reply?: RoomMessage;
  /** Puts a kept draft's reply target back. */
  restore: (id: string) => void;
  cancel: () => void;
  /** The thread this composer writes in; absent in the room itself. */
  thread?: string;
  /** Words of a message to add to the text, once. */
  quoted?: string;
  onQuoted?: () => void;
  /** A reply the person just chose; the text box takes focus for it. */
  focus?: string;
  /** The reply target a thread has by itself, which cannot be cancelled. */
  fixed?: string;
  /** Told while an unconfirmed send holds the words and what they answer. */
  onLocked?: (locked: boolean) => void;
  onSent?: (message: RoomMessage) => void;
  /** Answering publicly here would call this agent, which the person has not asked for yet. */
  consent?: { name: string; give: () => void };
  refresh: (action?: "sync" | "reset") => void;
}

/** Where the draft of a room, or of one of its threads, is kept. */
export function useRoomDraftKey(room: string, thread?: string) {
  const localKey = `native/${room}/${thread ?? ""}`;
  const scope = useConversationScope();
  return { scope, draftKey: `${scope}|${localKey}`, verified: useVerifiedKey(localKey) };
}

/**
 * A draft read from the device can arrive after its composer opened empty. An untouched
 * composer starts again with it; left as it was, its next write would remove that draft.
 */
export function RoomComposer(props: Props) {
  const [late, setLate] = useState({ count: 0, focused: false });
  return (
    <Composer
      key={late.count}
      {...props}
      focusOnMount={late.focused}
      onLateDraft={(focused) => setLate((l) => ({ count: l.count + 1, focused }))}
    />
  );
}

function Composer({
  feed,
  directory,
  name,
  offline,
  replyId,
  reply,
  restore,
  cancel,
  thread,
  quoted,
  onQuoted,
  focus,
  fixed,
  onLocked,
  onSent,
  consent,
  refresh,
  onLateDraft,
  focusOnMount,
}: Props & { onLateDraft: (focused: boolean) => void; focusOnMount: boolean }) {
  const t = useT(collab);
  const tc = useT(convMessages);
  const { platform } = useRuntime();
  const agentsOn = useAvailability("room-agents") === "live";
  const { scope, draftKey, verified } = useRoomDraftKey(feed.room.id, thread);
  const signedOut = useSignedOutCheck(verified);
  const [initial] = useState(() => decodeDraft(peekDraft(verified, draftKey)));
  const [text, setText] = useState(initial.text);
  const [recipients, pick] = useState(initial.recipients);
  const [restricted, restrict] = useState(initial.restricted);
  const save = (draft: RoomDraft) => {
    if (!signedOut()) writeDraft(verified, draftKey, encodeDraft(draft));
  };
  const current: RoomDraft = { text, restricted, recipients, reply: replyId };
  const { busy, conflict, uncertain, inflight, failed, wait, clear, submit, setFailed } = useRoomSend(
    feed,
    directory.self,
    setText,
    cancel,
    refresh,
    {
      pending: initial.pending,
      conflict: initial.conflict,
      refused: initial.refused,
      drop: () => save({ text: "", restricted: false, recipients: [] }),
      // Kept before it leaves: a composer that is gone when the answer comes must not offer
      // these words as unsent.
      hold: (pending: Envelope) => save({ ...current, pending }),
      // Also with this composer gone, but only for the same account and workspace and the same send.
      settle: (id: string, outcome: Outcome) => {
        if (outcome === "unknown" || scopeOf(useSession.getState()) !== scope) return;
        const draft = decodeDraft(peekDraft(verified, draftKey));
        if (draft.pending?.client_message_id === id) save(settled(draft, outcome));
      },
    },
    onSent,
  );
  const input = useRef<HTMLTextAreaElement>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: once, or it would undo a reply the person has since changed
  useEffect(() => {
    if (initial.reply) restore(initial.reply);
  }, [initial]);
  // Text typed before the identity was verified, or kept under it, comes to this composer.
  useEffect(() => {
    const d = decodeDraft(adoptDraft(verified, draftKey));
    if (!d.text) return;
    setText(d.text);
    pick(d.recipients);
    restrict(d.restricted);
  }, [verified, draftKey]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: writes when what is kept changes
  useEffect(() => {
    save({ ...current, pending: uncertain ?? inflight.current, conflict, refused: failed });
  }, [text, restricted, recipients, replyId, uncertain, conflict, failed]);
  useEffect(
    () =>
      onDraftsDiscarded((keys) => {
        if (verified && keys.includes(verified)) setText("");
      }),
    [verified],
  );
  const untouched = !text && !restricted && recipients.length === 0 && !uncertain && !inflight.current;
  const pristine = useRef(untouched);
  pristine.current = untouched;
  useEffect(
    () =>
      onDraftRestored((key) => {
        if (key === verified && pristine.current) onLateDraft(document.activeElement === input.current);
      }),
    [verified, onLateDraft],
  );
  const [formatting, setFormatting] = useState(false);
  const [refused, setRefused] = useState<{ why: Refusal; text: string } | null>(null);
  const composing = useRef(false);
  /** A format asked for in the middle of a word the input method is building: it goes after it. */
  const afterWord = useRef<Format | null>(null);
  const format = (kind: Format) => {
    const el = input.current;
    if (!el || el.readOnly) return;
    if (composing.current) {
      afterWord.current = kind;
      el.blur();
      return;
    }
    const edit = formatEdit(el.value, el.selectionStart, el.selectionEnd, kind);
    if (edit) applyEdit(el, edit);
    else el.focus();
    setRefused(edit ? null : { why: refusalOf(el.value, el.selectionStart, el.selectionEnd, kind), text: el.value });
  };
  const barId = `nr-format-${thread ?? "room"}`;
  useEffect(() => {
    if (!quoted) return;
    // An unconfirmed send keeps its words as they are.
    if (!input.current?.readOnly) {
      setText((prev) => `${prev.trim() ? `${prev.trimEnd()}\n\n` : ""}${quoted}\n\n`);
      setFailed(false);
    }
    input.current?.focus();
    onQuoted?.();
  }, [quoted, onQuoted, setFailed]);
  useEffect(() => {
    if (focus || focusOnMount) input.current?.focus();
  }, [focus, focusOnMount]);
  const direct = feed.room.kind === "dm";
  const options = feed.members.flatMap((m) => {
    const label = directory.people.get(m.id);
    return label && m.id !== directory.self ? [{ id: m.id, name: label }] : [];
  });
  const audienceValid =
    !restricted || (recipients.length > 0 && recipients.length <= 100 && recipients.every((id) => options.some((o) => o.id === id)));
  const unasked = restricted ? undefined : consent;
  const ready = !offline && !conflict && !busy && !wait && !unasked && !!text.trim() && audienceValid;
  function send() {
    if (!ready) return;
    void submit(text, restricted ? recipients : [], replyId).finally(() => input.current?.focus());
  }
  const locked = busy || !!uncertain;
  useEffect(() => {
    onLocked?.(locked);
    return () => onLocked?.(false);
  }, [locked, onLocked]);
  // The Gateway calls an agent for any public reply to its message, with or without an "@".
  const asks = !direct && !restricted && !consent && agentsOn && reply?.id === replyId && reply?.kind === "agent" ? reply : undefined;
  const asked = asks && (feed.agents.find((a) => a.id === asks.agent)?.name ?? t("agent"));
  const names = recipients
    .map((id) => directory.people.get(id))
    .filter(Boolean)
    .join(", ");
  const audience = restricted ? (names ? t("privateTo", { names }) : t("only")) : undefined;
  // The room's box and a thread's can be on screen together: each says which it is.
  const hint = thread ? [t("sayThread"), audience].filter(Boolean).join(" · ") : (audience ?? t("say", { name }));
  return (
    <form
      className="cv-composer nr-compose"
      onSubmit={(e) => {
        e.preventDefault();
        void send();
      }}
    >
      <div className="card pad col">
        {replyId && (
          <div className="row small">
            <span className="nr-truncate grow">
              {reply
                ? `${t("responding", {
                    name: directory.people.get(reply.user ?? "") ?? feed.agents.find((a) => a.id === reply.agent)?.name ?? t("system"),
                  })} · ${reply.body}`
                : t("missingParent")}
            </span>
            {replyId !== fixed && (
              <Button small variant="ghost" aria-label={t("cancel")} disabled={locked} onClick={cancel}>
                <Icon name="close" size={14} />
              </Button>
            )}
          </div>
        )}
        <DraftNotSaved draftKey={verified} text={text} />
        {asked && <div className="small">{t("asksAgent", { name: asked })}</div>}
        {unasked && (
          <div className="row wrap small">
            <span role="status">{t("threadAsks", { name: unasked.name })}</span>
            <Button
              small
              onClick={() => {
                unasked.give();
                input.current?.focus();
              }}
            >
              {t("askAgent", { name: unasked.name })}
            </Button>
          </div>
        )}
        {!direct && (
          <div className="row wrap nr-audience">
            <Button
              small
              variant={restricted ? "primary" : "secondary"}
              aria-expanded={restricted}
              disabled={locked}
              onClick={() => {
                restrict(!restricted);
                pick([]);
              }}
            >
              {t(restricted ? "private" : "public")}
            </Button>
            {!restricted &&
              agentsOn &&
              feed.agents.map((a) => (
                <Button
                  small
                  key={a.id}
                  variant="ghost"
                  disabled={locked}
                  onClick={() => {
                    setText((prev) => `${prev.trimEnd()}${prev.trim() ? " " : ""}@${a.id} `);
                    setFailed(false);
                    input.current?.focus();
                  }}
                >
                  @{a.name}
                </Button>
              ))}
          </div>
        )}
        {restricted && (
          <fieldset className="nr-options col" disabled={locked}>
            <Picker options={options} selected={recipients} onChange={pick} label={t("only")} />
            <span className="small muted">{t("privateHint")}</span>
          </fieldset>
        )}
        {restricted && names && <b className="small">{audience}</b>}
        <div className="row cv-write">
          <textarea
            className="input grow"
            ref={input}
            readOnly={locked}
            rows={2}
            maxLength={32768}
            aria-label={hint}
            placeholder={hint}
            value={text}
            onChange={(e) => {
              setText(e.target.value);
              setFailed(false);
              setRefused(null);
            }}
            onCompositionStart={() => {
              composing.current = true;
            }}
            onCompositionEnd={() => {
              composing.current = false;
              const kind = afterWord.current;
              afterWord.current = null;
              // Once the browser has put the finished word in the field.
              if (kind) setTimeout(() => format(kind));
            }}
            onKeyDown={(e) => {
              if (isComposingKey(e.nativeEvent)) return;
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                if (!uncertain) void send();
                return;
              }
              for (const [kind, binding] of Object.entries(COMPOSER_SHORTCUTS)) {
                if (!bindingMatches(e.nativeEvent, binding, platform)) continue;
                e.preventDefault();
                // A held key formats once, not on and off again.
                if (!e.repeat) format(kind as keyof typeof COMPOSER_SHORTCUTS);
                return;
              }
            }}
          />
          <button
            type="button"
            className="chip chip-n cv-format-toggle"
            aria-label={`Aa, ${tc("formatBar")}`}
            title={tc("formatBar")}
            aria-expanded={formatting}
            aria-controls={formatting ? barId : undefined}
            disabled={locked}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => setFormatting(!formatting)}
          >
            Aa
          </button>
          <button type="submit" className="btn-p" disabled={!ready}>
            {t(busy ? "sending" : uncertain ? "retry" : "send")}
          </button>
        </div>
        {/* Always present, so a screen reader hears the words arrive. */}
        <div role="status" className="small muted cv-format-note">
          {refused?.text === text ? tc(REFUSED_COPY[refused.why]) : ""}
        </div>
        {formatting && !locked && <FormatToolbar id={barId} area={input} onFormat={format} />}
        <span className="small muted cv-hint">
          <span aria-hidden="true">
            {tc("enterToSend", { key: formatShortcut("Enter") })} · {tc("shiftEnter", { key: formatShortcut("Shift+Enter") })}
          </span>
          <span className="sr">
            {tc("enterToSend", { key: spokenShortcut("Enter") })}. {tc("shiftEnter", { key: spokenShortcut("Shift+Enter") })}
          </span>
        </span>
        {failed && (
          <div className="small" role="alert">
            {t("messageError")}
          </div>
        )}
        {uncertain && !busy && (
          <div role="alert" className="row wrap small">
            {t(conflict ? "conflict" : "checking")} {t("replyPaused")}
            <Button small onClick={clear}>
              {t("dismiss")}
            </Button>
          </div>
        )}
      </div>
    </form>
  );
}
