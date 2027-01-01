import { formatTime, isRunId, mayBeChatImage, withoutFileTokens } from "@dewee/core";
import { Avatar, Chip } from "@dewee/ui";
import { memo, useId } from "react";
import { useConnectionState, useLocale, useT } from "../../runtime";
import { readMessages } from "../../shared/messages";
import { useSecondsLeft } from "../start/countdown";
import { useServerOrigin } from "../start/sign-in-adapter";
import { useCertificateCopy } from "../start/use-certificate-warning";
import type { TurnRefusal } from "./errors";
import { turnRefusalCopy } from "./file-problem-copy";
import { type DeliveredFile, MarkdownText, useAgentFilesOn } from "./markdown-text";
import { clientReasonMessages, convMessages, runStepsMessages } from "./messages";
import { PickBox, type PickMessage } from "./select-messages";
import { SentFileChips, sentFiles } from "./sent-files";
import { SetupCardView } from "./setup-card-view";
import type { Author, ChatMessage } from "./types";
import { WidgetView } from "./widgets/widget-view";

export interface MessageHandlers {
  onRetry?(id: string): void;
  onDiscard?(id: string): void;
  onOpenThread?(threadId: string): void;
  /**
   * Opens the steps of the run that wrote an agent reply; absent where they cannot be read.
   * `opener` is the pressed control, where focus returns (a tap does not focus it everywhere).
   */
  onViewSteps?(runId: string, opener?: HTMLElement): void;
}

/** Stable person hue so the same colleague keeps the same avatar colour. */
function hue(name: string): "green" | "orange" {
  let h = 0;
  for (const c of name) h = (h * 31 + c.charCodeAt(0)) | 0;
  return Math.abs(h) % 2 === 0 ? "green" : "orange";
}

/** `name` is the label shown beside it, used when the author row carries no name of its own. */
export function AuthorAvatar({ author, small, name }: { author: Author; small?: boolean; name?: string }) {
  const shown = author.name || name || "?";
  if (author.kind === "agent") return <Avatar name={shown} kind="agent" small={small} />;
  if (author.kind === "me") return <Avatar name={shown} small={small} />;
  return <Avatar name={shown} hue={hue(shown)} small={small} />;
}

/** Why the server refused a message, in the app's words: never the server's own. */
export const REFUSED_COPY = {
  "signed-out": "refusedSignedOut",
  denied: "refusedDenied",
  "not-member": "refusedNotMember",
  "not-found": "refusedNotFound",
  unsupported: "refusedUnsupported",
  outdated: "refusedOutdated",
  invalid: "refusedInvalid",
  "rate-limited": "refusedRateLimited",
} as const satisfies Record<TurnRefusal, keyof typeof convMessages.en>;

const SHARED_KIND = {
  image: "sharedImage",
  video: "sharedVideo",
  audio: "sharedAudio",
  document: "sharedDocument",
} as const;

/** Where a path in text ends: its end, whitespace, a closing mark, a query, or sentence punctuation. */
const PATH_END = /^(?:$|[\s)"'<>`*\]?#]|[.,;:!]+(?:$|\s))/;

/** What may not come right before a bare path the text turns into a file link (`markdown-text`'s own rule). */
const PATH_START_BLOCKED = /[\p{L}\p{N}._~:/@%\\-]/u;

/**
 * Whether the text shows `path` as a file link of its own: a link's target (relative, or on exactly
 * the signed-in server's origin `server`), or the whole bare path
 * outside code (not a longer path it begins, nor the end of an absolute URL). Code shows a path as
 * text, so a path only there still needs its own control.
 */
function linksPath(text: string, path: string, server: string | null): boolean {
  const prose = text.replace(/```[\s\S]*?(?:```|$)/g, " ").replace(/(`+)[\s\S]*?\1/g, " ");
  if (prose.includes(`](${path})`) || (server && prose.includes(`](${server}${path})`))) return true;
  for (let i = prose.indexOf(path); i >= 0; i = prose.indexOf(path, i + 1)) {
    if (PATH_START_BLOCKED.test(prose[i - 1] ?? "")) continue;
    if (PATH_END.test(prose.slice(i + path.length, i + path.length + 8))) return true;
  }
  return false;
}

/**
 * The files an agent's message delivered that open by their path. One its text already links is
 * linked once, where the text puts it: it is listed only when it is an image, for its thumbnail.
 */
function deliveredFiles(m: ChatMessage, server: string | null): DeliveredFile[] {
  const text = withoutFileTokens(m.text);
  return (m.attachments ?? []).flatMap((a) => {
    if (!a.path) return [];
    const linked = linksPath(text, a.path, server);
    const image = mayBeChatImage(a);
    return linked && !image ? [] : [{ path: a.path, name: a.name, image, linked }];
  });
}

/** The names of the files a message carried, as sent or as history lists them. */
function messageFiles(m: ChatMessage): string[] {
  return m.fileNames ?? m.media?.map((f) => f.filename) ?? [];
}

function Delivery({ m, handlers }: { m: ChatMessage; handlers: MessageHandlers }) {
  const t = useT(convMessages);
  const tr = useT(readMessages);
  const tc = useT(clientReasonMessages);
  const certificate = useCertificateCopy();
  const waitId = useId();
  const online = useConnectionState() === "connected";
  // A rate limit's wait, whether it refused the message or left its outcome unknown: Retry
  // and "Check and retry" stay focusable but inert, with the time left as their reason.
  const settledBadly = m.delivery === "failed" || m.delivery === "unknown";
  const waitS = useSecondsLeft(settledBadly ? (m.failure?.retryAt ?? null) : null) ?? 0;
  const waiting = waitS > 0;
  const reason = m.failure?.clientReason
    ? tc(m.failure.clientReason)
    : m.failure?.fileRefusal
      ? t(turnRefusalCopy(m.failure.fileRefusal, messageFiles(m).length))
      : m.failure?.refused
        ? t(REFUSED_COPY[m.failure.refused])
        : undefined;
  switch (m.delivery) {
    case "sending":
      return <div className="small muted">{t("sending")}</div>;
    case "queued":
      return <div className="small muted">{t(online ? "queuedOnline" : "queued")}</div>;
    case "unknown":
    case "failed": {
      // A refusal that trying again cannot fix offers no Retry; its reason is the next step.
      const canRetry = m.delivery === "unknown" || m.failure?.retryable !== false;
      return (
        <div className="row wrap small" style={{ gap: 8, marginTop: 4 }} role="alert">
          <Chip tone={m.delivery === "failed" ? "bad" : "warn"}>
            {m.delivery === "failed" ? t("failed") : m.unconfirmed ? t("unconfirmed") : t("unknown")}
          </Chip>
          {m.delivery === "unknown" && m.unconfirmed && <span className="sub">{t("unconfirmedNote")}</span>}
          {reason && <span className="sub">{t("refusedReason", { reason })}</span>}
          {m.checkFailed && <span className="sub">{certificate.body(t("checkFailed"))}</span>}
          {handlers.onRetry && canRetry && (
            <button
              type="button"
              className="btn btn-sm"
              aria-disabled={waiting || undefined}
              aria-describedby={waiting ? waitId : undefined}
              onClick={waiting ? undefined : () => handlers.onRetry?.(m.id)}
            >
              {m.delivery === "unknown" ? t("checkRetry") : t("retry")}
            </button>
          )}
          {handlers.onRetry && canRetry && waiting && (
            <span id={waitId} className="sub">
              {tr("retryIn", { s: waitS })}
            </span>
          )}
          {handlers.onDiscard && (
            <button type="button" className="btn-d btn-sm" onClick={() => handlers.onDiscard?.(m.id)}>
              {t("delete")}
            </button>
          )}
        </div>
      );
    }
    default:
      return null;
  }
}

/** One message: author line, text with mentions, typed widget, thread link and delivery state. */
export const MessageItem = memo(function MessageItem({
  m,
  continued,
  names,
  compact,
  handlers,
  fallbackName,
  position,
  total,
  found,
  picked,
  onPick,
}: {
  m: ChatMessage;
  /** Its place among all rows of the log, given while only some of them are mounted. */
  position?: number;
  total?: number;
  /** It holds the match find in conversation is at. */
  found?: boolean;
  /** While selecting messages: whether this one is selected. */
  picked?: boolean;
  onPick?: PickMessage;
  /** The name this author goes by elsewhere in the conversation, for rows that carry none. */
  fallbackName?: string;
  /** Same author as the previous message moments ago: hide the avatar and author line. */
  continued?: boolean;
  names: string[];
  compact?: boolean;
  handlers: MessageHandlers;
}) {
  const t = useT(convMessages);
  const ts = useT(runStepsMessages);
  const whoId = useId();
  const fromAgent = m.author.kind === "agent";
  // A person's files are display-only chips, each file once, whether history or this device lists it.
  const files = fromAgent ? [] : sentFiles(m);
  // An agent's delivered files open where its file links do; any other file stays a named card.
  const canOpen = useAgentFilesOn(fromAgent);
  const server = useServerOrigin();
  const delivered = canOpen ? deliveredFiles(m, server) : [];
  const cards = fromAgent ? (m.attachments ?? []).filter((a) => !(canOpen && a.path)) : [];
  const locale = useLocale();
  const name =
    m.author.name ||
    fallbackName ||
    (m.author.kind === "me" ? t("you") : m.author.kind === "agent" ? t("agentFallback") : t("unknownMember"));
  const meta = [m.at === undefined ? "" : formatTime(new Date(m.at), locale), m.forName ? t("forName", { name: m.forName }) : ""]
    .filter(Boolean)
    .join(" · ");
  const threadLabel = m.thread
    ? m.thread.lastAt === undefined
      ? t("threadRepliesCount", { n: m.thread.count })
      : t("threadReplies", { n: m.thread.count, time: formatTime(new Date(m.thread.lastAt), locale) })
    : "";
  const footer = [m.seenBy ? t("seenBy", { name: m.seenBy }) : "", m.edited ? t("edited") : ""].filter(Boolean).join(" · ");
  return (
    <li
      className="msg"
      data-row={m.id}
      aria-posinset={position}
      aria-setsize={total}
      aria-current={found || undefined}
      data-picked={picked || undefined}
    >
      {picked !== undefined && onPick && (
        <PickBox id={m.id} who={[name, meta].filter(Boolean).join(", ")} text={m.text} picked={picked} onPick={onPick} />
      )}
      {continued ? (
        <span style={{ width: compact ? 24 : 32, flex: "none" }} aria-hidden="true" />
      ) : (
        <AuthorAvatar author={m.author} name={name} small={compact} />
      )}
      <div className="grow" style={{ minWidth: 0 }}>
        <div id={whoId} className={continued ? "who sr" : "who"}>
          <b>{name}</b> {m.author.kind === "agent" && <span className="tag">{t("agentTag")}</span>} <span className="muted">{meta}</span>
        </div>
        {(m.text || delivered.length > 0) && (
          <MarkdownText text={m.text} names={names} small={compact} fromAgent={fromAgent} files={delivered} />
        )}
        <SentFileChips files={files} />
        {cards.length > 0 && (
          <ul className="cv-shared row wrap small" aria-label={t("sharedFiles")}>
            {cards.map((a, i) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: attachments are positional and immutable
              <li key={i} className="cv-shared-file" title={t("sharedNoPreview")}>
                <b>{t(SHARED_KIND[a.kind])}</b>
                {a.name && <span className="muted"> · {a.name}</span>}
                <span className="sub"> — {t("sharedNoPreview")}</span>
              </li>
            ))}
          </ul>
        )}
        {m.widget && <WidgetView data={m.widget} />}
        {m.setupCard && <SetupCardView card={m.setupCard} />}
        {m.interrupted && <div className="small muted">{m.interrupted === "stopped" ? t("stoppedNote") : t("failedNote")}</div>}
        {m.thread &&
          (handlers.onOpenThread ? (
            <button
              type="button"
              className="btn-g row small"
              style={{ gap: 6, marginTop: 6, padding: "2px 4px", color: "var(--accent-ink)" }}
              onClick={() => m.thread && handlers.onOpenThread?.(m.thread.id)}
            >
              {m.thread.lastBy && <AuthorAvatar author={m.thread.lastBy} small />}
              {threadLabel}
            </button>
          ) : (
            // Threads cannot be opened here: a plain summary, not a control that does nothing.
            <div className="row small muted" style={{ gap: 6, marginTop: 6 }}>
              {threadLabel}
            </div>
          ))}
        {footer && <div className="small muted">{footer}</div>}
        {m.author.kind === "agent" && handlers.onViewSteps && isRunId(m.runId) && (
          <button
            type="button"
            className="btn-g small cv-msg-act"
            style={{ marginTop: 4 }}
            // Every reply's button reads "View steps": its author and time tell them apart.
            aria-describedby={whoId}
            onClick={(e) => m.runId && handlers.onViewSteps?.(m.runId, e.currentTarget)}
          >
            {ts("viewSteps")}
          </button>
        )}
        <Delivery m={m} handlers={handlers} />
      </div>
    </li>
  );
});
