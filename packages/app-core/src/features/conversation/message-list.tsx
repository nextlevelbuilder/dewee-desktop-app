import { formatDate } from "@dewee/core";
import { Avatar, Chip } from "@dewee/ui";
import { Fragment, type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useLocale, useT } from "../../runtime";
import { isRunActive, type RunState } from "./chat-reducer";
import { MarkdownText, spokenText } from "./markdown-text";
import { type MessageHandlers, MessageItem } from "./message-item";
import { convMessages } from "./messages";
import type { ChatMessage } from "./types";

const GROUP_MS = 3 * 60_000;
const dayKey = (at: number) => new Date(at).toDateString();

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
function StreamingItem({ run, agentName, names, compact }: { run: RunState; agentName: string; names: string[]; compact?: boolean }) {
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
    <li className="msg" aria-busy="true">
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

function RunOutcome({ run, agentName, onRetry, onDismiss }: { run: RunState; agentName: string; onRetry(): void; onDismiss(): void }) {
  const t = useT(convMessages);
  if (run.status === "failed") {
    return (
      <li className="card pad col" role="alert" style={{ maxWidth: 560, borderColor: "var(--danger)" }}>
        <div className="row">
          <Chip tone="bad">{t("runFailed", { agent: agentName })}</Chip>
        </div>
        {run.error && <div className="small sub">{t("runFailedReason", { reason: run.error })}</div>}
        <div className="row wrap">
          <button type="button" className="btn-p btn-sm" onClick={onRetry}>
            {t("askAgain")}
          </button>
          <button type="button" className="btn-g btn-sm" onClick={onDismiss}>
            {t("dismiss")}
          </button>
        </div>
      </li>
    );
  }
  return (
    <li className="row small muted" role="status">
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
  messages,
  run,
  agentName,
  names,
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
  onRetryRun(): void;
  onDismissRun(): void;
  empty?: ReactNode;
  label: string;
  older?: OlderMessages;
}) {
  const t = useT(convMessages);
  const dayLabel = useDayLabel();
  const scroller = useRef<HTMLElement>(null);
  const atBottom = useRef(true);
  const [unseen, setUnseen] = useState(false);
  const [announce, setAnnounce] = useState("");
  const first = messages[0];
  const last = messages.at(-1);
  const active = isRunActive(run);
  // History rows may come without an author name: show the same person or agent the rest of
  // the conversation names, so an avatar never falls back to "?".
  const meName = messages.find((x) => x.author.kind === "me" && x.author.name)?.author.name;
  /** Where the log stood after the last render or scroll, to keep it in place when earlier messages arrive. */
  const anchor = useRef<{ first?: string; height: number; top: number }>({ height: 0, top: 0 });
  /** Focus is in the earlier-messages control, so it moves to the log when the control goes away. */
  const olderFocused = useRef(false);
  /** An earlier page was being read as of the last render. */
  const olderLoading = useRef(false);
  const olderSaid = useRef(0);
  const hasOlder = !!older;

  // Earlier messages added above keep the ones on screen where they were. Runs after every
  // render, comparing with the one before.
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const prev = anchor.current;
    const kept = prev.first === undefined || first?.id === prev.first ? -1 : messages.findIndex((m) => m.id === prev.first);
    if (kept > 0) {
      el.scrollTop = prev.top + (el.scrollHeight - prev.height);
      // The log stays where it was, so say what arrived above it, but only for a read the
      // person asked for (history landing above a message sent early is not news).
      if (olderLoading.current) {
        const key = hasOlder ? (kept === 1 ? "olderLoadedOne" : "olderLoaded") : kept === 1 ? "olderStartOne" : "olderStart";
        // Alternate a trailing no-break space so the same words are read again on a second load.
        olderSaid.current += 1;
        setAnnounce(`${t(key, { n: kept })}${olderSaid.current % 2 ? "" : "\u00a0"}`);
      }
    }
    anchor.current = { first: first?.id, height: el.scrollHeight, top: el.scrollTop };
    // Seen loading in this render or the one before: a page arriving with the end of its read counts.
    olderLoading.current = !!older?.loading;
  });

  // The control went away (the first message is shown) while focused: focus the log, not the page.
  useLayoutEffect(() => {
    if (hasOlder || !olderFocused.current) return;
    olderFocused.current = false;
    scroller.current?.focus();
  }, [hasOlder]);

  // Keep the newest message in view unless the reader scrolled up; then offer a jump.
  // biome-ignore lint/correctness/useExhaustiveDependencies: re-run when content grows
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el) return;
    if (atBottom.current) el.scrollTop = el.scrollHeight;
    else setUnseen(true);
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
    const text = (spokenText(last.text) || files || last.widget?.kind || "").slice(0, 240);
    if (last.author.kind === "agent") setAnnounce(t("announceDone", { agent: last.author.name || t("agentFallback"), text }));
    else if (last.author.kind === "person") setAnnounce(t("announceNew", { name: last.author.name || t("unknownMember"), text }));
  }, [last, t]);
  useEffect(() => {
    if (active) setAnnounce(t("announceStart", { agent: run?.agentName || agentName }));
  }, [active, run?.agentName, agentName, t]);

  const jump = () => {
    const el = scroller.current;
    if (el) el.scrollTop = el.scrollHeight;
    atBottom.current = true;
    setUnseen(false);
  };

  return (
    <div className="cv-list-wrap">
      <section
        ref={scroller}
        className="cv-list"
        // biome-ignore lint/a11y/noNoninteractiveTabindex: the scrollable log must be keyboard-scrollable
        tabIndex={0}
        aria-label={label}
        onScroll={(e) => {
          const el = e.currentTarget;
          atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
          anchor.current = { ...anchor.current, height: el.scrollHeight, top: el.scrollTop };
          if (atBottom.current) setUnseen(false);
        }}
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
          className="col"
          style={{ listStyle: "none", margin: 0, padding: 0, gap: compact ? "var(--space-message-tight)" : "var(--space-message)" }}
        >
          {messages.map((m, i) => {
            const prev = messages[i - 1];
            // Messages without a usable time get no day divider and are never grouped by time.
            const newDay = m.at !== undefined && (prev?.at === undefined || dayKey(prev.at) !== dayKey(m.at));
            const continued =
              !newDay &&
              !!prev &&
              prev.author.kind === m.author.kind &&
              prev.author.name === m.author.name &&
              m.at !== undefined &&
              prev.at !== undefined &&
              m.at - prev.at < GROUP_MS &&
              !prev.delivery;
            return (
              <Fragment key={m.id}>
                {newDay && m.at !== undefined && (
                  <li className="divider mono small muted" style={{ textTransform: "uppercase" }}>
                    {dayLabel(m.at)}
                  </li>
                )}
                <MessageItem
                  m={m}
                  continued={continued}
                  names={names}
                  compact={compact}
                  handlers={handlers}
                  fallbackName={m.author.kind === "agent" ? agentName : m.author.kind === "me" ? meName : undefined}
                />
              </Fragment>
            );
          })}
          {run && active && <StreamingItem run={run} agentName={run.agentName || agentName} names={names} compact={compact} />}
          {run && !active && <RunOutcome run={run} agentName={run.agentName || agentName} onRetry={onRetryRun} onDismiss={onDismissRun} />}
        </ol>
      </section>
      {unseen && (
        <button type="button" className="btn btn-sm lift cv-jump" onClick={jump}>
          {t("jumpLatest")} ↓
        </button>
      )}
      <div className="sr" aria-live="polite" aria-atomic="true">
        {announce}
      </div>
    </div>
  );
}
