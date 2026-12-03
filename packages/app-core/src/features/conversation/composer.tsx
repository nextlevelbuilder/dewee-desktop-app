import type { MediaRef } from "@dewee/core";
import { Icon } from "@dewee/ui";
import { type DragEvent, type KeyboardEvent, useEffect, useId, useRef, useState } from "react";
import { useAvailability, useLocale, useRuntime, useT } from "../../runtime";
import { formatBytes } from "../start/build-info";
import { adoptDraft, onDraftsDiscarded, peekDraft, writeDraft } from "./drafts";
import { convMessages } from "./messages";
import { useConversationScope } from "./scope";
import { OffButton } from "./ui-helpers";
import { type Attachment, canRetry, useAttachments } from "./use-attachments";
import { useVerifiedKey } from "./verified-key";

export interface ComposerItem {
  id: string;
  label: string;
}

function Menu({
  id,
  label,
  items,
  empty,
  onPick,
  onClose,
}: {
  id: string;
  label: string;
  items: ComposerItem[];
  empty: string;
  onPick(item: ComposerItem): void;
  onClose(): void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => ref.current?.querySelector<HTMLElement>("[role=menuitem]")?.focus(), []);
  const onKey = (e: KeyboardEvent) => {
    const all = [...(ref.current?.querySelectorAll<HTMLElement>("[role=menuitem]") ?? [])];
    const i = all.indexOf(document.activeElement as HTMLElement);
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      all[(i + (e.key === "ArrowDown" ? 1 : all.length - 1)) % all.length]?.focus();
    } else if (e.key === "Escape") {
      e.stopPropagation();
      onClose();
    }
  };
  return (
    <div ref={ref} id={id} role="menu" aria-label={label} tabIndex={-1} className="card float cv-menu" onKeyDown={onKey}>
      {items.length === 0 && (
        <div className="small muted" style={{ padding: 8 }}>
          {empty}
        </div>
      )}
      {items.map((it) => (
        <button
          key={it.id}
          type="button"
          role="menuitem"
          className="list-i"
          style={{ width: "100%", border: 0, background: "transparent" }}
          onClick={() => onPick(it)}
        >
          {it.label}
        </button>
      ))}
    </div>
  );
}

/** True when a drag carries files (not text or a link). */
const carriesFiles = (e: DragEvent) => [...e.dataTransfer.types].includes("Files");

/** One attached file: its name, size and state, with Stop, Retry or Remove. */
function FileChip({ file, onRemove, onRetry }: { file: Attachment; onRemove(): void; onRetry(): void }) {
  const t = useT(convMessages);
  const locale = useLocale();
  const moving = file.state === "waiting" || file.state === "uploading" || file.state === "finishing";
  const percent = file.size > 0 ? Math.min(100, Math.floor((file.sent / file.size) * 100)) : 0;
  const status =
    file.state === "waiting"
      ? t("fileWaiting")
      : file.state === "uploading"
        ? t("fileUploading", { percent })
        : file.state === "finishing"
          ? t("fileFinishing")
          : file.state === "ready"
            ? t("fileReady")
            : {
                "too-large": t("fileTooLarge"),
                empty: t("fileEmpty"),
                off: t("fileOff"),
                refused: t("fileRefused"),
                "rate-limited": t("fileRateLimited"),
                failed: t("fileFailed"),
              }[file.problem ?? "failed"];
  return (
    <li className={`cv-file${file.state === "failed" ? " cv-file-bad" : ""}`}>
      <div className="grow" style={{ minWidth: 0 }}>
        <div className="cv-file-name" title={file.name}>
          {file.name}
        </div>
        <div className="small muted" role={file.state === "failed" ? "alert" : undefined}>
          {formatBytes(file.size, locale)} · {status}
        </div>
        {(file.state === "uploading" || file.state === "finishing") && (
          <div
            className="cv-file-bar"
            role="progressbar"
            aria-label={file.name}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={file.state === "finishing" ? 100 : percent}
          >
            <span style={{ width: `${file.state === "finishing" ? 100 : percent}%` }} />
          </div>
        )}
      </div>
      {canRetry(file) && (
        <button type="button" className="btn btn-sm" aria-label={t("retryUpload", { name: file.name })} onClick={onRetry}>
          {t("retry")}
        </button>
      )}
      <button
        type="button"
        className="btn-g btn-sm"
        aria-label={moving ? t("stopUpload", { name: file.name }) : t("removeFile", { name: file.name })}
        title={moving ? t("stopUpload", { name: file.name }) : t("removeFile", { name: file.name })}
        onClick={onRemove}
      >
        <Icon name="close" size={14} />
      </button>
    </li>
  );
}

/**
 * Message composer. Enter sends, Shift+Enter adds a line, and IME composition (Vietnamese
 * Telex/VNI) is never interrupted. While an agent answers, Send becomes Stop.
 *
 * Where the server offers attachments (`attachments` live), files are added with Attach,
 * by pasting or by dropping them on the composer, and upload at once. A message with files
 * goes only once every file is uploaded and it has words: the server takes no file alone.
 */
export function Composer({
  draftKey: localKey,
  placeholder,
  onSend,
  running,
  onStop,
  agents,
  apps,
  onOpenApp,
  minimal,
}: {
  draftKey: string;
  placeholder: string;
  /** `media`: the uploaded files the message names; absent for a message without files. */
  onSend(text: string, media?: MediaRef[]): void;
  running?: boolean;
  onStop?(): void;
  /** Mention targets; omitted where messages cannot be routed to another agent. */
  agents?: ComposerItem[];
  apps?: ComposerItem[];
  onOpenApp?(id: string): void;
  /** DM style: text field and send button only. */
  minimal?: boolean;
}) {
  const t = useT(convMessages);
  const scopedKey = `${useConversationScope()}|${localKey}`;
  const verified = useVerifiedKey(localKey);
  const [text, setTextState] = useState(() => peekDraft(verified, scopedKey));
  const setText = (v: string) => {
    setTextState(v);
    writeDraft(verified, scopedKey, v);
  };
  const [menu, setMenu] = useState<"agent" | "app" | null>(null);
  const area = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const menuId = useId();
  const hintId = useId();
  const { transport } = useRuntime();
  // Files only where the server offers them; a refused upload has the map read again.
  const attachOn = useAvailability("attachments") === "live" && !minimal;
  const files = useAttachments(transport, scopedKey);
  const [dragging, setDragging] = useState(false);
  const filesBlock =
    files.items.length === 0 ? null : !text.trim() ? "filesNeedText" : files.busy ? "filesUploading" : files.failed ? "filesFailed" : null;

  useEffect(() => setTextState(adoptDraft(verified, scopedKey)), [verified, scopedKey]);
  // Signed out on purpose (in another window, say) while this composer is open: its text goes too.
  useEffect(
    () =>
      onDraftsDiscarded((keys) => {
        if (!verified || !keys.includes(verified)) return;
        setTextState("");
        files.clear();
      }),
    [verified, files.clear],
  );

  const submit = () => {
    if (running || !text.trim() || files.busy || files.failed) return;
    onSend(text, files.ready.length ? files.ready : undefined);
    setText("");
    files.clear();
  };
  const onDrag = (e: DragEvent<HTMLDivElement>, over: boolean) => {
    if (!attachOn || !carriesFiles(e)) return;
    e.preventDefault();
    setDragging(over);
  };
  const insert = (snippet: string, atStart = false) => {
    const el = area.current;
    const pos = el?.selectionStart ?? text.length;
    const next = atStart ? `${snippet}${text}` : `${text.slice(0, pos)}${snippet}${text.slice(pos)}`;
    setText(next);
    requestAnimationFrame(() => {
      el?.focus();
      const caret = atStart ? snippet.length : pos + snippet.length;
      el?.setSelectionRange(caret, caret);
    });
  };
  const closeMenu = () => {
    setMenu(null);
    area.current?.focus();
  };

  return (
    <div className="cv-composer">
      {/* biome-ignore lint/a11y/noStaticElementInteractions: dropping files is a shortcut; Attach and paste do the same */}
      <div
        className={`card col${dragging ? " cv-dropping" : ""}`}
        style={{ padding: "10px 12px", gap: 8, borderColor: dragging ? "var(--accent)" : "var(--rule-strong)", position: "relative" }}
        onDragOver={(e) => onDrag(e, true)}
        onDragLeave={(e) => onDrag(e, false)}
        onDrop={(e) => {
          if (!attachOn || !carriesFiles(e)) return;
          e.preventDefault();
          setDragging(false);
          files.add([...e.dataTransfer.files]);
        }}
      >
        {dragging && (
          <div className="cv-drop small" aria-hidden="true">
            {t("dropFiles")}
          </div>
        )}
        {files.items.length > 0 && (
          <ul className="cv-files" aria-label={t("attachedFiles")}>
            {files.items.map((f) => (
              <FileChip key={f.id} file={f} onRemove={() => files.remove(f.id)} onRetry={() => files.retry(f.id)} />
            ))}
          </ul>
        )}
        {files.tooMany && (
          <div className="small" role="alert" style={{ color: "var(--danger)" }}>
            {t("tooManyFiles")}
          </div>
        )}
        <label>
          <span className="sr">{t("messageLabel")}</span>
          <textarea
            ref={area}
            className="grow"
            rows={minimal ? 1 : 2}
            value={text}
            placeholder={placeholder}
            aria-describedby={hintId}
            onChange={(e) => setText(e.target.value)}
            onPaste={(e) => {
              const pasted = [...e.clipboardData.files];
              // Text with a picture of itself (a spreadsheet or document copy) pastes as text.
              if (!attachOn || !pasted.length || [...e.clipboardData.types].includes("text/plain")) return;
              e.preventDefault();
              files.add(pasted);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                submit();
              }
            }}
            style={{ width: "100%", border: 0, outline: 0, background: "transparent", color: "inherit", font: "inherit" }}
          />
        </label>
        {menu === "agent" && (
          <Menu
            id={menuId}
            label={t("pickAgent")}
            items={agents ?? []}
            empty={t("noAgents")}
            onClose={closeMenu}
            onPick={(a) => {
              setMenu(null);
              insert(`@${a.label} `);
            }}
          />
        )}
        {menu === "app" && (
          <Menu
            id={menuId}
            label={t("pickMiniApp")}
            items={apps ?? []}
            empty={t("noMiniApps")}
            onClose={closeMenu}
            onPick={(a) => {
              setMenu(null);
              onOpenApp?.(a.id);
            }}
          />
        )}
        <div className="row wrap" style={{ gap: 6 }}>
          {!minimal && (
            <>
              {agents && (
                <button
                  type="button"
                  className="chip chip-n"
                  aria-haspopup="menu"
                  aria-expanded={menu === "agent"}
                  onClick={() => setMenu(menu === "agent" ? null : "agent")}
                >
                  {t("chipAgent")}
                </button>
              )}
              {onOpenApp && (
                <button
                  type="button"
                  className="chip chip-n"
                  aria-haspopup="menu"
                  aria-expanded={menu === "app"}
                  onClick={() => setMenu(menu === "app" ? null : "app")}
                >
                  <Icon name="apps" size={12} />
                  {t("chipMiniApp")}
                </button>
              )}
              {attachOn ? (
                <>
                  <button type="button" className="chip chip-n" title={t("attachFiles")} onClick={() => picker.current?.click()}>
                    <Icon name="attach" size={12} />
                    {t("attach")}
                    <span className="sr">. {t("attachFiles")}</span>
                  </button>
                  <input
                    ref={picker}
                    type="file"
                    multiple
                    hidden
                    tabIndex={-1}
                    aria-hidden="true"
                    onChange={(e) => {
                      files.add([...(e.target.files ?? [])]);
                      e.target.value = "";
                    }}
                  />
                </>
              ) : (
                <OffButton className="chip chip-n" reason={t("attachOffTitle")}>
                  {t("attachOff")}
                </OffButton>
              )}
            </>
          )}
          <span id={hintId} className="small muted cv-hint" style={{ marginLeft: "auto" }} title={t("shiftEnter")} aria-live="polite">
            {filesBlock ? (
              t(filesBlock)
            ) : (
              <>
                {t("enterToSend")}
                <span className="sr">. {t("shiftEnter")}</span>
              </>
            )}
          </span>
          {running ? (
            <button
              type="button"
              className="btn"
              aria-label={t("stopAnswer")}
              title={t("stopAnswer")}
              onClick={onStop}
              style={{ padding: "8px 10px" }}
            >
              <Icon name="stop" size={16} strokeWidth={2} />
            </button>
          ) : (
            <button
              type="button"
              className="btn-p"
              aria-label={t("send")}
              title={t("send")}
              onClick={submit}
              disabled={!text.trim() || files.busy || files.failed}
              style={{ padding: "8px 10px" }}
            >
              <Icon name="send" size={16} strokeWidth={2} />
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
