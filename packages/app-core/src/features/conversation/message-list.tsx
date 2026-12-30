import { formatDate, mayBeChatImage } from "@dewee/core";
import { Avatar } from "@dewee/ui";
import { type ReactNode, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router";
import { useAvailability, useLocale, useT } from "../../runtime";
import { isRunActive, type RunState } from "./chat-reducer";
import { useFindInLog } from "./find-in-conversation";
import { MarkdownText, spokenText } from "./markdown-text";
import { type MessageHandlers, MessageItem } from "./message-item";
import { convMessages } from "./messages";
import { useMessageSelection } from "./select-messages";
import { setupCardMessages } from "./setup-card-messages";
import type { ChatMessage } from "./types";
import { type LogRow, useMessageWindow } from "./use-message-window";

const GROUP_MS = 3 * 60_000;
const dayKey = (at: number) => new Date(at).toDateString();

/** Up to this many messages every row is mounted; a longer log mounts only those near the viewport. */
export const WINDOW_ABOVE = 200;
/** Rows of the log that are not messages: the running answer and how a run ended. */
const RUN_ROW = "run:";
const DAY_ROW = "day:";

/** One row: a message, or the divider above the first message of a day. */
interface Row extends LogRow {
  m: ChatMessage;
  continued: boolean;
}

function toRows(messages: readonly ChatMessage[]): Row[] {
  const rows: Row[] = [];
  let prev: ChatMessage | undefined;
  let prevDay: string | undefined;
  for (const m of messages) {
    // Messages without a usable time get no day divider and are never grouped by time.
    const day = m.at === undefined ? undefined : dayKey(m.at);
    const newDay = day !== undefined && day !== prevDay;
    const continued =
      !newDay &&
      !!prev &&
      prev.author.kind === m.author.kind &&
      prev.author.name === m.author.name &&
      m.at !== undefined &&
      prev.at !== undefined &&
      m.at - prev.at < GROUP_MS &&
      !prev.delivery;
    if (newDay) rows.push({ key: `${DAY_ROW}${m.id}`, divider: true, m, continued: false });
    // The first two show an alert (see Delivery in message-item.tsx); a card being answered holds
    // what the person picked, typed or uploaded for it.
    const answering = !!m.setupCard?.supported && !!m.setupCard.ask && m.setupCard.status === "pending";
    rows.push({ key: m.id, m, continued, keep: m.delivery === "failed" || m.delivery === "unknown" || answering });
    prev = m;
    prevDay = day;
  }
  return rows;
}

/** A guess at the height of a row not laid out yet; being wrong only costs a correction later. */
function rowHeight({ m, divider, continued }: Row, width: number): number {
  if (divider) return 20;
  // About 7.2px a character, in lines of at most 64ch.
  const lines = Math.ceil(m.text.length / Math.min(74, Math.max(20, (width - 90) / 7.2)));
  // Thumbnails of images an agent sent, 120px wide with their file's button under them.
  const images = m.author.kind === "agent" ? (m.attachments ?? []).filter((a) => a.path && mayBeChatImage(a)).length : 0;
  const thumbnails = Math.ceil(images / Math.max(1, Math.floor((width - 60) / 132))) * 120;
  const extras =
    thumbnails +
    (m.widget || m.setupCard ? 180 : 0) +
    (m.attachments?.length || m.media?.length || m.fileNames?.length ? 40 : 0) +
    (m.thread ? 30 : 0);
  return Math.max(continued ? 22 : 32, (continued ? 0 : 20) + lines * 22 + extras);
}

/** The previous array while its items are the same, so rows are not rebuilt or drawn again for nothing. */
function useSameItems<T>(items: T[]): T[] {
  const [kept, setKept] = useState(items);
  if (kept === items) return kept;
  if (kept.length === items.length && kept.every((x, i) => x === items[i])) return kept;
  setKept(items);
  return items;
}

function useDayLabel() {
  const t = useT(convMessages);
  const locale = useLocale();
  return (at: number) => {
    const d = new Date(at);
    const today = new Date();
    const yesterday = new Date(today);
    yesterday.setDate(today.getDate() - 1);
    const rel =
      d.toDateString() === today.toDateString() ? t("today") : d.toDateString() === yesterday.toDateString() ? t("yesterday") : "";
    return [rel, formatDate(d, locale)].filter(Boolean).join(" · ");
  };
}

/** The streaming agent answer: progress line plus text so far. */
function StreamingItem({
  run,
  agentName,
  names,
  compact,
  position,
}: {
  run: RunState;
  agentName: string;
  names: string[];
  compact?: boolean;
  /** Its place (the last) among all rows, given while only some of them are mounted. */
  position?: number;
}) {
  const t = useT(convMessages);
  // Tool identifiers are internal; only a neutral "using a tool" status is shown.
  const tool = [...run.tools].reverse().find((x) => !x.done) ?? run.tools.at(-1);
  const status =
    run.status === "stopping"
      ? t("stopping")
      : run.status === "retrying"
        ? t("retrying", { n: run.attempt ?? 2 })
        : tool && !tool.done
          ? t("usingTool")
          : run.resumed && !run.text
            ? t("stillRunning", { agent: agentName })
            : run.thinking || !run.text
              ? t("thinking", { agent: agentName })
              : "";
  return (
    <li className="msg" aria-busy="true" data-row={RUN_ROW} aria-posinset={position} aria-setsize={position}>
      <Avatar name={agentName} kind="agent" small={compact} />
      <div className="grow" style={{ minWidth: 0 }}>
        <div className="who">
          <b>{agentName}</b> <span className="tag">{t("agentTag")}</span>
        </div>
        {run.text && <MarkdownText text={run.text} names={names} small={compact} fromAgent />}
        {status && (
          <div className="row small muted" style={{ gap: 6 }}>
            <span className="cv-dots" aria-hidden="true">
              <i />
              <i />
              <i />
            </span>
            {status}
          </div>
        )}
        {tool?.done && <div className="small muted">{t("toolDone")}</div>}
      </div>
    </li>
  );
}

function RunOutcome({ run, agentName, onRetry, onDismiss }: { run: RunState; agentName: string; onRetry?(): void; onDismiss(): void }) {
  const t = useT(convMessages);
  const usage = useAvailability("usage") === "live";
  // A spend cap is not a fault of this answer: asking again would only meet it again.
  if (run.status === "failed" && run.code === "usage_cap_exceeded") {
    return (
      <li className="card pad col" role="alert" data-row={RUN_ROW} style={{ maxWidth: 560 }}>
        <div className="row">
          <span className="chip chip-warn chip-wrap">{t("runCapped", { agent: agentName })}</span>
        </div>
        <div className="small sub">{t("runCappedNext")}</div>
        <div className="row wrap">
          {usage && (
            <Link className="btn btn-sm" to="/usage">
              {t("openUsage")}
            </Link>
          )}
          <button type="button" className="btn-g btn-sm" onClick={onDismiss}>
            {t("dismiss")}
          </button>
        </div>
      </li>
    );
  }
  if (run.status === "failed") {
    return (
      <li className="card pad col" role="alert" data-row={RUN_ROW} style={{ maxWidth: 560, borderColor: "var(--danger)" }}>
        <div className="row">
          {/* A whole sentence: unlike other chips it wraps, so its end stays readable on a phone. */}
          <span className="chip chip-bad chip-wrap">{t("runFailed", { agent: agentName })}</span>
        </div>
        {run.error && <div className="small sub">{t("runFailedReason", { reason: run.error })}</div>}
        <div className="row wrap">
          {onRetry && run.ask !== null && (
            <button type="button" className="btn-p btn-sm" onClick={onRetry}>
              {t("askAgain")}
            </button>
          )}
          <button type="button" className="btn-g btn-sm" onClick={onDismiss}>
            {t("dismiss")}
          </button>
        </div>
      </li>
    );
  }
  return (
    <li className="row small muted" role="status" data-row={RUN_ROW}>
      {t("runCancelled", { agent: agentName })}
      <button type="button" className="btn-g btn-sm" onClick={onDismiss}>
        {t("dismiss")}
      </button>
    </li>
  );
}

/** Earlier messages of the conversation, read when the person asks. */
export interface OlderMessages {
  loading: boolean;
  /** The last read failed; its Try again stays in place. */
  failed: boolean;
  error?: unknown;
  load(): unknown;
}

/**
 * The control above the earliest message shown, on one row so a failure does not move the
 * log. While loading it stays focusable (`aria-disabled`, the press is ignored), so focus is
 * never dropped mid-read.
 */
function OlderControl({ older, onFocusChange }: { older: OlderMessages; onFocusChange(focused: boolean): void }) {
  const t = useT(convMessages);
  return (
    <div className="cv-older small">
      {older.failed && <span role="alert">{t("olderError")}</span>}
      <button
        type="button"
        className="btn btn-sm"
        onFocus={() => onFocusChange(true)}
        // Only a move to another element ends it: a control removed while focused moves focus nowhere.
        onBlur={(e) => {
          if (e.relatedTarget) onFocusChange(false);
        }}
        onClick={() => {
          if (!older.loading) void older.load();
        }}
        aria-disabled={older.loading}
        aria-busy={older.loading}
      >
        {older.loading ? t("loadingOlder") : older.failed ? t("tryAgain") : t("loadOlder")}
      </button>
    </div>
  );
}

/**
 * Accessible conversation log. Streaming text updates are not announced word by word:
 * a separate polite live region announces when an answer starts and when it lands.
 */
export function MessageList({
  messages: given,
  run,
  agentName,
  names: givenNames,
  compact,
  handlers,
  onRetryRun,
  onDismissRun,
  empty,
  label,
  older,
}: {
  messages: ChatMessage[];
  run: RunState | null;
  agentName: string;
  names: string[];
  compact?: boolean;
  handlers: MessageHandlers;
  /** Absent when the run has no message of the person's to ask again. */
  onRetryRun?(): void;
  onDismissRun(): void;
  empty?: ReactNode;
  label: string;
  older?: OlderMessages;
}) {
  const t = useT(convMessages);
  const tc = useT(setupCardMessages);
  const dayLabel = useDayLabel();
  // A streamed chunk hands over new arrays with the same messages and names in them.
  const messages = useSameItems(given);
  const names = useSameItems(givenNames);
  const rows = useMemo(() => toRows(messages), [messages]);
  const { scroller, list, following, mounted, skipped, scrolled, toEnd, reveal, reading, goBack } = useMessageWindow({
    rows,
    windowed: messages.length > WINDOW_ABOVE,
    estimate: (i, width) => rowHeight(rows[i] as Row, width),
  });
  const [unseen, setUnseen] = useState(false);
  /** Find took the reader away from the end; the ref is for reading it back in the same event. */
  const [away, setAway] = useState(false);
  const awayNow = useRef(false);
  const noteAway = (is: boolean) => {
    awayNow.current = is;
    setAway(is);
    if (following.current) setUnseen(false);
  };
  const [announce, setAnnounce] = useState("");
  const find = useFindInLog({
    messages,
    names,
    list,
    scroller,
    mounted,
    reading: () => ({ ...reading(), away: awayNow.current }),
    hasOlder: !!older,
    reveal: (key, spotIn) => {
      reveal(key, spotIn);
      // A match away from the end leaves the way back to the latest message on screen.
      noteAway(!following.current);
    },
    goBack: (place) => {
      goBack(place);
      // The way back is offered there only if it was before; news that came since still offers it.
      noteAway(place.away && !following.current);
    },
  });
  const first = messages[0];
  const last = messages.at(-1);
  const active = isRunActive(run);
  // History rows may come without an author name: show the same person or agent the rest of
  // the conversation names, so an avatar never falls back to "?".
  const meName = useMemo(() => messages.find((x) => x.author.kind === "me" && x.author.name)?.author.name, [messages]);
  const fallbackName = (m: ChatMessage) => (m.author.kind === "agent" ? agentName : m.author.kind === "me" ? meName : undefined);
  const select = useMessageSelection({
    messages,
    nameOf: (m) =>
      m.author.name || fallbackName(m) || t(m.author.kind === "me" ? "you" : m.author.kind === "agent" ? "agentFallback" : "unknownMember"),
    list,
    scroller,
    lastInView: () => reading().rows.at(-1)?.key,
  });
  /** The first message as of the last render, to say how many arrived above it. */
  const firstShown = useRef<string>(undefined);
  /** Focus is in the earlier-messages control, so it moves to the log when the control goes away. */
  const olderFocused = useRef(false);
  /** An earlier page was being read as of the last render. */
  const olderLoading = useRef(false);
  const olderSaid = useRef(0);
  const hasOlder = !!older;

  // Earlier messages arriving above leave the log where it was, so say what arrived, but only
  // for a read the person asked for (history landing above a message sent early is not news).
  // Runs after every render, comparing with the one before.
  useLayoutEffect(() => {
    const before = firstShown.current;
    const added = before === undefined || first?.id === before ? 0 : messages.findIndex((m) => m.id === before);
    if (added > 0 && olderLoading.current) {
      const key = hasOlder ? (added === 1 ? "olderLoadedOne" : "olderLoaded") : added === 1 ? "olderStartOne" : "olderStart";
      // Alternate a trailing no-break space so the same words are read again on a second load.
      olderSaid.current += 1;
      setAnnounce(`${t(key, { n: added })}${olderSaid.current % 2 ? "" : "\u00a0"}`);
    }
    firstShown.current = first?.id;
    // Seen loading in this render or the one before: a page arriving with the end of its read counts.
    olderLoading.current = !!older?.loading;
  });

  // The control went away (the first message is shown) while focused: focus the log, not the page.
  useLayoutEffect(() => {
    if (hasOlder || !olderFocused.current) return;
    olderFocused.current = false;
    scroller.current?.focus();
  }, [hasOlder, scroller]);

  /** A press that takes its own button away leaves focus on the log, not the page. */
  const leave = (press: () => void) => {
    scroller.current?.focus();
    press();
  };

  // The log follows its end unless the reader scrolled up; then offer a jump to what is new.
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-run when content grows
  useLayoutEffect(() => {
    if (!following.current) setUnseen(true);
  }, [last?.id, last?.delivery, run?.text, run?.status, run?.tools.length]);

  const lastAnnounced = useRef(last?.id);
  useEffect(() => {
    if (!last || last.id === lastAnnounced.current) return;
    const primed = lastAnnounced.current !== undefined;
    lastAnnounced.current = last.id;
    // Loading history is not news; only messages arriving afterwards are announced.
    if (!primed) return;
    // Plain words, never the text's marks or a file's path or token; a reply of files only is read as their names.
    const files = (last.attachments ?? []).flatMap((a) => (a.name ? [a.name] : [])).join(", ");
    const card = last.setupCard && (last.setupCard.supported ? last.setupCard.title : tc("unsupportedTitle"));
    const text = (spokenText(last.text) || files || last.widget?.kind || card || "").slice(0, 240);
    if (last.author.kind === "agent") setAnnounce(t("announceDone", { agent: last.author.name || t("agentFallback"), text }));
    else if (last.author.kind === "person") setAnnounce(t("announceNew", { name: last.author.name || t("unknownMember"), text }));
  }, [last, t, tc]);
  useEffect(() => {
    if (active) setAnnounce(t("announceStart", { agent: run?.agentName || agentName }));
  }, [active, run?.agentName, agentName, t]);

  const jump = () => {
    toEnd();
    noteAway(false);
  };

  // While only some rows are mounted each says its place among all of them, and an empty
  // stretch as tall as the rows it stands for keeps the scrollbar honest.
  const total = mounted ? rows.length + (run && active ? 1 : 0) : undefined;
  const body: ReactNode[] = [];
  const skip = (from: number, to: number) => {
    if (to > from)
      body.push(
        <li key={`skip:${from ? rows[from - 1]?.key : ""}`} aria-hidden="true" style={{ height: skipped(from, to), flex: "none" }} />,
      );
  };
  let next = 0;
  for (const i of mounted ?? rows.keys()) {
    const { key, m, divider, continued } = rows[i] as Row;
    if (mounted) skip(next, i);
    next = i + 1;
    const position = mounted ? next : undefined;
    body.push(
      divider && m.at !== undefined ? (
        <li
          key={key}
          className="divider mono small muted"
          style={{ textTransform: "uppercase" }}
          data-row={key}
          data-divider=""
          aria-posinset={position}
          aria-setsize={total}
        >
          {dayLabel(m.at)}
        </li>
      ) : (
        <MessageItem
          key={key}
          m={m}
          continued={continued}
          names={names}
          compact={compact}
          handlers={handlers}
          fallbackName={fallbackName(m)}
          position={position}
          total={total}
          found={find.current === key}
          picked={select.picked(m)}
          onPick={select.pick}
        />
      ),
    );
  }
  if (mounted) skip(next, rows.length);

  return (
    <>
      <div className="cv-list-wrap">
        {find.bar}
        <section
          ref={scroller}
          className="cv-list"
          // biome-ignore lint/a11y/noNoninteractiveTabindex: the scrollable log must be keyboard-scrollable
          tabIndex={0}
          aria-label={label}
          onScroll={() => {
            if (scrolled()) noteAway(false);
          }}
          onKeyDown={select.onKeyDown}
        >
          {older && (
            <OlderControl
              older={older}
              onFocusChange={(focused) => {
                olderFocused.current = focused;
              }}
            />
          )}
          {messages.length === 0 && !run && empty}
          <ol
            ref={list}
            className="col"
            style={{ listStyle: "none", margin: 0, padding: 0, gap: compact ? "var(--space-message-tight)" : "var(--space-message)" }}
          >
            {body}
            {run && active && (
              <StreamingItem
                run={run}
                agentName={run.agentName || agentName}
                names={names}
                compact={compact}
                position={mounted ? rows.length + 1 : undefined}
              />
            )}
            {run && !active && (
              <RunOutcome
                run={run}
                agentName={run.agentName || agentName}
                onRetry={onRetryRun && (() => leave(onRetryRun))}
                onDismiss={() => leave(onDismissRun)}
              />
            )}
          </ol>
        </section>
        {(unseen || away) && (
          <button type="button" className="btn btn-sm lift cv-jump" onClick={jump}>
            {t("jumpLatest")} ↓
          </button>
        )}
        <div className="sr" aria-live="polite" aria-atomic="true">
          {announce}
        </div>
      </div>
      {select.bar}
    </>
  );
}
