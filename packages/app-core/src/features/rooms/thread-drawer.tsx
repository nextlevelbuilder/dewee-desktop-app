import { Button, Icon } from "@dewee/ui";
import { useCallback, useEffect, useRef, useState } from "react";
import { useAvailability, useT } from "../../runtime";
import { isComposingKey } from "../../shared/composing-key";
import { peekDraft } from "../conversation/drafts";
import { COMPACT_QUERY, useMediaQuery } from "../conversation/ui-helpers";
import { RoomComposer, useRoomDraftKey } from "./composer";
import { decodeDraft } from "./draft";
import { type Feed, threadMessages } from "./feed";
import { collab } from "./messages";
import { quoteOf } from "./quote";
import { Timeline } from "./timeline";
import type { Directory, RoomMessage } from "./wire";

/** How many older pages are read looking for a thread's first message before asking. */
const MAX_PAGES = 20;

/** One thread beside the room, with a composer of its own that answers into it. */
export function ThreadDrawer({
  root,
  feed,
  directory,
  name,
  paging,
  request,
  failed,
  online,
  send,
  visible,
  close,
}: {
  root: string;
  feed: Feed;
  directory: Directory;
  name: string;
  paging?: boolean;
  request: (action?: "seen" | "older" | "sync" | "reset") => void;
  failed: boolean;
  online: boolean;
  /** This person may post in the room. */
  send: boolean;
  visible: boolean;
  close: () => void;
}) {
  const t = useT(collab);
  // Words kept for this thread come back with what they answer, so they are never out of sight.
  const { draftKey, verified } = useRoomDraftKey(feed.room.id, root);
  const [kept] = useState(() => decodeDraft(peekDraft(verified, draftKey)).reply ?? "");
  const [reply, setReply] = useState(kept);
  /** The reply put back from a draft; it does not pull focus into the text box. */
  const restored = useRef(kept);
  /** This person's last public message here, which answers the thread before the feed has it. */
  const [sent, setSent] = useState<RoomMessage>();
  /** This person has sent here privately. Nothing answers a private message. */
  const [whispered, setWhispered] = useState(false);
  const onSent = useCallback((message: RoomMessage) => (message.canReply ? setSent(message) : setWhispered(true)), []);
  const [quoted, setQuoted] = useState("");
  const cancel = useCallback(() => {
    restored.current = "";
    setReply("");
  }, []);
  const onQuoted = useCallback(() => setQuoted(""), []);
  const [locked, setLocked] = useState(false);
  const agentsOn = useAvailability("room-agents") === "live";
  const compact = useMediaQuery(COMPACT_QUERY);
  const first = feed.messages.find((m) => m.id === root);
  const chosen = feed.messages.find((m) => m.id === reply && m.canReply);
  // Answering an agent's message calls that agent, so a thread never does that on its own:
  // it answers its first message, or else the first thing a person wrote in it.
  const calls = !!first && first.kind === "agent" && agentsOn && feed.room.kind !== "dm";
  const fallback =
    first?.canReply && !calls
      ? first
      : first &&
        (threadMessages(feed.messages, root).find((m) => m.kind === "human" && m.canReply) ??
          (sent && !feed.messages.some((m) => m.id === sent.id) ? sent : undefined));
  // A private send where nothing else can be answered: the composer stays on the first message,
  // which does not call its agent while the words are private. Making them public asks first.
  const held = !chosen && !fallback && calls && whispered && first?.canReply ? first : undefined;
  const parent = chosen ?? fallback ?? held;
  const asked = calls && first?.canReply ? (feed.agents.find((a) => a.id === first.agent)?.name ?? t("agent")) : undefined;

  // The first message may be older than what is loaded.
  const pages = useRef(new Set<string>());
  const [, again] = useState(0);
  const older = feed.older;
  const seeking = !first && !failed && !!older && (pages.current.has(older) || pages.current.size < MAX_PAGES);
  useEffect(() => {
    if (!seeking || paging || !older) return;
    pages.current.add(older);
    request("older");
  }, [seeking, paging, older, request]);
  const retry = () => {
    pages.current = new Set();
    again((n) => n + 1);
    request(older ? "older" : "sync");
  };

  const panel = useRef<HTMLElement>(null);
  const narrow = useRef(compact);
  useEffect(() => {
    // Into the thread; on a phone not into the text box, whose keyboard would cover it.
    const box = narrow.current ? null : panel.current?.querySelector("textarea");
    (box ?? panel.current?.querySelector<HTMLElement>("header button"))?.focus();
  }, []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || isComposingKey(e) || document.querySelector('[aria-modal="true"]')) return;
      close();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [close]);
  return (
    <aside ref={panel} className="cv-panel nr-thread" aria-label={t("thread")}>
      <header className="row cv-head">
        <h2 className="grow nr-truncate">{t("thread")}</h2>
        <Button small variant="ghost" aria-label={t("closeThread")} onClick={close}>
          <Icon name="close" size={14} />
        </Button>
      </header>
      {!first && (
        <div className="cv-list-notice row wrap small" role="status">
          {t(seeking ? "seeking" : failed ? "seekFailed" : "seekMissing")}
          {!seeking && (
            <Button small onClick={retry}>
              {t("again")}
            </Button>
          )}
        </div>
      )}
      <Timeline
        locked={locked}
        root={root}
        feed={feed}
        directory={directory}
        label={t("thread")}
        paging={paging}
        request={request}
        failed={failed}
        visible={visible}
        reply={
          send
            ? (m) => {
                restored.current = "";
                setReply(m.id);
              }
            : undefined
        }
        quote={
          send && parent
            ? (m, words) => {
                // Quoting must not call an agent, which answering its message would.
                if (m.kind !== "agent") setReply(m.id);
                setQuoted(quoteOf(words));
              }
            : undefined
        }
      />
      {send && parent ? (
        <RoomComposer
          key={feed.room.epoch}
          thread={root}
          feed={feed}
          directory={directory}
          name={name}
          offline={!online || failed}
          replyId={parent.id}
          reply={parent}
          focus={chosen?.id === restored.current ? undefined : chosen?.id}
          onSent={onSent}
          consent={held && asked ? { name: asked, give: () => setReply(held.id) } : undefined}
          fixed={fallback?.id ?? held?.id}
          restore={(id) => id !== fallback?.id && setReply(id)}
          quoted={quoted}
          onQuoted={onQuoted}
          onLocked={setLocked}
          cancel={cancel}
          refresh={request}
        />
      ) : !send ? (
        <div className="cv-composer small muted">{t("readOnly")}</div>
      ) : asked ? (
        <div className="cv-composer small col">
          <span>{t("threadAsks", { name: asked })}</span>
          <Button small onClick={() => setReply(root)}>
            {t("askAgent", { name: asked })}
          </Button>
        </div>
      ) : first ? (
        <div className="cv-composer small muted">{t("cannotReply")}</div>
      ) : null}
    </aside>
  );
}
