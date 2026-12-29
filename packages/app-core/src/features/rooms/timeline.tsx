import { formatDateTime } from "@dewee/core";
import { Avatar, Button, Chip } from "@dewee/ui";
import { type ReactNode, useEffect, useMemo, useState } from "react";
import { useLocale, useRuntime, useT } from "../../runtime";
import { useFindInLog } from "../conversation/find-in-conversation";
import { MarkdownText } from "../conversation/markdown-text";
import { convMessages } from "../conversation/messages";
import { PickBox, useMessageSelection } from "../conversation/select-messages";
import type { ChatMessage } from "../conversation/types";
import { useMessageWindow } from "../conversation/use-message-window";
import { type Feed, threadMessages } from "./feed";
import { collab } from "./messages";
import { ResultActions } from "./result-actions";
import { useJump } from "./use-jump";
import type { Directory, RoomMessage } from "./wire";

const phases = new Map<string, keyof typeof collab.en>([
  ["running", "running"],
  ["completed", "completed"],
  ["accepted", "accepted"],
  ["failed", "failedRun"],
  ["cancelled", "cancelled"],
  ["needs_approval", "needs_approval"],
] as const);

export function Timeline({
  feed,
  directory,
  label,
  paging,
  request,
  reply,
  quote,
  openThread,
  locked = false,
  visible,
  root,
  failed = false,
  target,
}: {
  feed: Feed;
  directory: Directory;
  label: string;
  paging?: boolean;
  request: (action: "seen" | "older" | "sync" | "reset") => void;
  reply?: (m: RoomMessage) => void;
  /** Puts words of a message into the composer, answering it. */
  quote?: (m: RoomMessage, words: string) => void;
  /** Opens a message's thread; `from` is the control used, to give focus back to. */
  openThread?: (id: string, from: HTMLElement) => void;
  /** The composer holds an unconfirmed send, so what it answers cannot change. */
  locked?: boolean;
  visible: boolean;
  /** Shows one thread: the message it starts from and what answers it. */
  root?: string;
  /** The last read of the room failed. */
  failed?: boolean;
  /** A message a link asked for. */
  target?: string;
}) {
  const t = useT(collab);
  const tc = useT(convMessages);
  const locale = useLocale();
  const timeline = useMemo(() => (root ? threadMessages(feed.messages, root) : feed.messages), [feed.messages, root]);
  const byId = useMemo(() => new Map(feed.messages.map((m) => [m.id, m])), [feed.messages]);
  const accepted = useMemo(
    () => new Set(feed.messages.filter((m) => m.private && m.phase === "accepted").map((m) => m.task)),
    [feed.messages],
  );
  const roots = useMemo(() => new Set(feed.messages.map((m) => m.root ?? m.reply).filter(Boolean)), [feed.messages]);
  const rows = useMemo(() => timeline.map((m) => ({ key: m.id })), [timeline]);
  const { scroller, list, following, mounted, skipped, scrolled, toEnd, reveal, reading, goBack } = useMessageWindow({
    rows,
    windowed: rows.length > 200,
    estimate: () => 110,
  });
  const [away, setAway] = useState(false);
  const { platform } = useRuntime();
  /** How the last "Copy link" ended. */
  const [link, setLink] = useState<{ id: string; url: string; copied: boolean }>();
  const copyLink = async (id: string) => {
    const url = `${window.location.origin}/${feed.room.kind === "dm" ? "dm" : "rooms"}/${feed.room.id}?message=${encodeURIComponent(id)}`;
    setLink(undefined);
    try {
      await navigator.clipboard.writeText(url);
      setLink({ id, url, copied: true });
    } catch {
      setLink({ id, url, copied: false });
    }
  };
  const ids = useMemo(() => timeline.map((m) => m.id), [timeline]);
  const found = useJump({
    ids,
    older: feed.older,
    paging,
    failed,
    loadOlder: () => request("older"),
    list,
    reveal,
    arrived: () => setAway(!scrolled()),
  });
  const { jump } = found;
  useEffect(() => {
    if (target) jump(target);
  }, [target, jump]);
  /** A message as it reads on screen: run statuses are shown in the reader's language. */
  const shownBody = (m: RoomMessage) => {
    const phase = m.phase ? (phases.get(m.phase) ?? "unknownRun") : null;
    if (phase && !m.private && m.kind === "agent") return t(phase === "completed" ? "delivered" : phase);
    return m.phase === "accepted" ? t("accepted") : m.body;
  };
  const words = (m: RoomMessage) => {
    const row = [...(list.current?.children ?? [])].find((li) => (li as HTMLElement).dataset.row === m.id);
    const text = row?.querySelector(".md");
    const selection = window.getSelection();
    const chosen = selection && !selection.isCollapsed && text?.contains(selection.anchorNode) && text.contains(selection.focusNode);
    return (chosen && selection.toString().trim()) || shownBody(m);
  };
  useEffect(() => {
    const seen = () => {
      if (visible && !root && !away && following.current && document.visibilityState !== "hidden" && feed.latest > 0) request("seen");
    };
    seen();
    document.addEventListener("visibilitychange", seen);
    return () => document.removeEventListener("visibilitychange", seen);
  }, [away, following, request, feed.latest, root, visible]);
  const names = useMemo(() => feed.agents.map((a) => a.id), [feed.agents]);
  const sender = (m: RoomMessage) =>
    m.kind === "system"
      ? t("system")
      : m.kind === "agent"
        ? (feed.agents.find((a) => a.id === m.agent)?.name ?? t("agent"))
        : m.user === directory.self
          ? tc("you")
          : (directory.people.get(m.user ?? "") ?? tc("unknownMember"));
  // The shared find, selection and copy read messages in the conversation's shape.
  // biome-ignore lint/correctness/useExhaustiveDependencies: names and words follow these
  const messages = useMemo<ChatMessage[]>(
    () =>
      timeline.map((m) => ({
        id: m.id,
        author: { kind: m.kind === "agent" ? "agent" : m.user === directory.self ? "me" : "person", name: sender(m) },
        text: m.removed ? "" : shownBody(m),
        at: m.at,
      })),
    [timeline, directory, feed.agents, locale],
  );
  const find = useFindInLog({
    messages,
    names,
    list,
    scroller,
    mounted,
    reading: () => ({ ...reading(), away }),
    hasOlder: !!feed.older,
    reveal: (id, spotIn) => {
      reveal(id, spotIn);
      setAway(!scrolled());
    },
    goBack: (place) => {
      goBack(place);
      setAway(place.away);
    },
  });
  // A removed message has no words to find, but a copy says that it was there and is gone.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the line follows the language
  const copyable = useMemo(
    () => messages.map((m) => (byId.get(m.id)?.removed ? { ...m, text: t("removed") } : m)),
    [messages, byId, locale],
  );
  const select = useMessageSelection({
    messages: copyable,
    // A copied private message says that it was private.
    nameOf: (m) => (byId.get(m.id)?.private ? `${m.author.name} (${t("private")})` : m.author.name),
    list,
    scroller,
    lastInView: () => reading().rows.at(-1)?.key,
  });
  const body: ReactNode[] = [];
  const skip = (start: number, end: number) => {
    if (start < end) body.push(<li key={`gap:${start}`} aria-hidden="true" style={{ height: skipped(start, end), flex: "none" }} />);
  };
  let next = 0;
  for (const i of mounted ?? timeline.keys()) {
    if (mounted) skip(next, i);
    next = i + 1;
    const m = timeline[i]!;
    const name = sender(m);
    const picked = select.picked(copyable[i]!);
    const parent = m.reply ? byId.get(m.reply) : undefined;
    const phase = m.phase ? (phases.get(m.phase) ?? "unknownRun") : null;
    body.push(
      <li
        className="msg"
        data-row={m.id}
        key={m.id}
        tabIndex={-1}
        data-picked={picked || undefined}
        aria-current={found.current === m.id || find.current === m.id || undefined}
        aria-posinset={i + 1}
        aria-setsize={timeline.length}
      >
        {picked !== undefined && <PickBox id={m.id} who={name} text={copyable[i]!.text} picked={picked} onPick={select.pick} />}
        <Avatar kind={m.kind === "agent" ? "agent" : "person"} name={name} />
        <div className="grow">
          <div className="who row wrap">
            <b>{name}</b>
            {m.kind === "agent" && <span className="tag">{tc("agentTag")}</span>}
            {m.private && <Chip>{t("private")}</Chip>}
            {phase && m.private && m.phase !== "accepted" && <Chip tone="neutral">{t(phase)}</Chip>}
            <time className="muted">{formatDateTime(new Date(m.at), locale)}</time>
          </div>
          {m.removed ? (
            <span className="muted">{t("removed")}</span>
          ) : (
            <>
              {m.reply &&
                (parent?.removed ? (
                  <div className="small muted nr-truncate">{t("removed")}</div>
                ) : (
                  <button type="button" className="nr-parent small muted nr-truncate" onClick={() => found.jump(m.reply!)}>
                    {parent ? `${t("responding", { name: sender(parent) })} · ${parent.body}` : t("missingParent")}
                  </button>
                ))}
              <MarkdownText text={shownBody(m)} names={names} />
              <div className="row wrap">
                {reply && m.canReply && (
                  <Button small variant="ghost" disabled={locked} onClick={() => reply(m)}>
                    {t("reply")}
                  </Button>
                )}
                {quote && m.canReply && (
                  // The press must not clear the selected words before they are read.
                  <Button
                    small
                    variant="ghost"
                    disabled={locked}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => quote(m, words(m))}
                  >
                    {t("quote")}
                  </Button>
                )}
                {!root && openThread && (roots.has(m.id) || (m.canReply && !m.reply && !m.root)) && (
                  <Button small variant="ghost" onClick={(e) => openThread(m.id, e.currentTarget)}>
                    {t(roots.has(m.id) ? "anchor" : "startThread")}
                  </Button>
                )}
                {platform === "web" && (
                  <Button small variant="ghost" onClick={() => void copyLink(m.id)}>
                    {t("copyLink")}
                  </Button>
                )}
                {m.private && m.kind === "agent" && (
                  <ResultActions roomId={feed.room.id} message={m} accepted={accepted.has(m.task)} refresh={request} />
                )}
              </div>
              {link?.id === m.id &&
                (link.copied ? (
                  <div className="small muted" role="status">
                    {t("linkCopied")}
                  </div>
                ) : (
                  <label className="col small" role="alert">
                    {t("linkRefused")}
                    <input className="input small" readOnly value={link.url} onFocus={(e) => e.currentTarget.select()} />
                  </label>
                ))}
            </>
          )}
        </div>
      </li>,
    );
  }
  if (mounted) skip(next, rows.length);
  return (
    <>
      <div className="cv-list-wrap">
        {(found.seeking || found.problem) && (
          <div className="cv-list-notice row wrap small" role="status">
            {t(found.seeking ? "seeking" : found.problem === "failed" ? "seekFailed" : "seekMissing")}
            <Button small variant="ghost" onClick={found.seeking ? found.cancel : found.dismiss}>
              {t(found.seeking ? "cancel" : "close")}
            </Button>
          </div>
        )}
        {find.bar}
        <section
          ref={scroller}
          className="cv-list"
          // biome-ignore lint/a11y/noNoninteractiveTabindex: the scrollable log must be keyboard-scrollable
          tabIndex={0}
          aria-label={label}
          onScroll={() => setAway(!scrolled())}
          onKeyDown={select.onKeyDown}
        >
          {feed.older && (
            <div className="cv-older">
              <Button small disabled={paging} onClick={() => request("older")}>
                {t("earlier")}
              </Button>
            </div>
          )}
          {!timeline.length && <div className="muted s13">{t(root ? "missingParent" : "emptyRoom")}</div>}
          <ol ref={list} className="col nr-log">
            {body}
          </ol>
        </section>
        {away && (
          <Button
            small
            className="cv-jump"
            onClick={() => {
              toEnd();
              setAway(false);
            }}
          >
            {t("latest")}
          </Button>
        )}
      </div>
      {select.bar}
    </>
  );
}
