import { Icon } from "@dewee/ui";
import { useEffect, useId, useRef, useState } from "react";
import type { DemoThread } from "../../features/conversation/demo-store";
import { MessageItem } from "../../features/conversation/message-item";
import { convMessages } from "../../features/conversation/messages";
import type { ChatMessage } from "../../features/conversation/types";
import { useT } from "../../runtime";
import { isComposingKey } from "../../shared/composing-key";
import { useSession } from "../../shell/session";
import { threadMessages } from "./messages";

const noHandlers = {};

/**
 * Thread side panel (design board 05). Replies are demo samples kept on this device:
 * there is no client RPC method for threads yet. "Also send to DM" posts the reply
 * into the open conversation through its own send path.
 */
export function ThreadPanel({
  thread,
  names,
  onClose,
  onAlsoSend,
}: {
  /** Undefined when the thread is not available to this user. */
  thread: DemoThread | undefined;
  names: string[];
  onClose(): void;
  onAlsoSend(text: string): void;
}) {
  const t = useT(threadMessages);
  const tc = useT(convMessages);
  const me = useSession((s) => s.user);
  const [replies, setReplies] = useState<ChatMessage[]>(() => thread?.replies ?? []);
  const [text, setText] = useState("");
  const [also, setAlso] = useState(false);
  const panel = useRef<HTMLElement>(null);
  const alsoId = useId();

  useEffect(() => {
    // Move focus into the thread, and give it back to whatever opened it on close.
    const opener = document.activeElement as HTMLElement | null;
    panel.current?.querySelector<HTMLElement>("textarea")?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || isComposingKey(e)) return;
      // One press closes one thing.
      e.preventDefault();
      onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      if (opener?.isConnected) opener.focus();
    };
  }, [onClose]);

  const submit = () => {
    const body = text.trim();
    if (!body) return;
    setReplies((r) => [...r, { id: `tr-${Date.now()}`, author: { kind: "me", name: me?.name ?? "" }, text: body, at: Date.now() }]);
    if (also) onAlsoSend(body);
    setText("");
  };

  return (
    <aside ref={panel} className="panel cv-panel" aria-label={t("thread")}>
      <div className="row" style={{ padding: "12px 16px", borderBottom: "1px solid var(--rule)" }}>
        <div className="grow">
          <h2 style={{ margin: 0, fontSize: 14 }}>{t("thread")}</h2>
          {thread && <div className="small muted">{t("threadMeta", { title: thread.title, n: replies.length })}</div>}
        </div>
        <button type="button" className="btn-g" aria-label={t("closeThread")} title={t("closeThread")} onClick={onClose}>
          <Icon name="close" size={16} />
        </button>
      </div>
      <div className="col" style={{ padding: 16, gap: 14, flex: 1, overflow: "auto" }}>
        {!thread ? (
          <div className="small muted">{t("threadMissing")}</div>
        ) : (
          <ol className="col" style={{ listStyle: "none", margin: 0, padding: 0, gap: 14 }} aria-label={t("thread")}>
            {replies.map((m) => (
              <MessageItem key={m.id} m={m} names={names} compact handlers={noHandlers} />
            ))}
          </ol>
        )}
        {replies.some((r) => r.id.startsWith("tr-")) && <div className="small muted">{tc("localOnly")}</div>}
      </div>
      {thread && (
        <div style={{ padding: "12px 16px" }}>
          <label htmlFor={alsoId} className="row small sub" style={{ gap: 6, marginBottom: 8 }}>
            <input id={alsoId} type="checkbox" checked={also} onChange={(e) => setAlso(e.target.checked)} />
            {t("alsoSend")}
          </label>
          <div className="card row" style={{ padding: "8px 10px", gap: 8 }}>
            <label className="grow">
              <span className="sr">{t("replyLabel")}</span>
              <textarea
                rows={1}
                value={text}
                placeholder={t("replyLabel")}
                onChange={(e) => setText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey && !isComposingKey(e.nativeEvent)) {
                    e.preventDefault();
                    submit();
                  }
                }}
                style={{ width: "100%", border: 0, outline: 0, background: "transparent", color: "inherit", font: "inherit" }}
              />
            </label>
            <button
              type="button"
              className="btn-p btn-sm"
              onClick={submit}
              disabled={!text.trim()}
              aria-label={t("reply")}
              title={t("reply")}
            >
              <Icon name="send" size={14} strokeWidth={2} />
            </button>
          </div>
        </div>
      )}
    </aside>
  );
}
