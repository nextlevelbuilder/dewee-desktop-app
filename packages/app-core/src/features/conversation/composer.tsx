import { MAX_MEDIA_FILES, type MediaRef } from "@dewee/core";
import { formatShortcut, Icon, spokenShortcut } from "@dewee/ui";
import { type DragEvent, type KeyboardEvent, useEffect, useId, useRef, useState } from "react";
import { useAvailability, useLocale, useRuntime, useT } from "../../runtime";
import { isComposingKey } from "../../shared/composing-key";
import { carriesFiles } from "../../shell/file-drop-guard";
import { bindingMatches, COMPOSER_SHORTCUTS } from "../../shell/shortcut-registry";
import { formatBytes } from "../start/build-info";
import { useCertificateCopy } from "../start/use-certificate-warning";
import { reportAttached } from "./attached-files";
import { AttachedPreview } from "./attached-preview";
import { applyEdit, type Format, formatEdit, type Refusal, refusalOf } from "./composer-format";
import { asTyped, isSnippet, lineCount, pasteLinkEdit, snippetName } from "./composer-paste";
import { pasteMessages } from "./composer-paste-messages";
import { useReferences } from "./composer-references";
import { DraftNotSaved } from "./draft-not-saved";
import { adoptDraft, onDraftsDiscarded, peekDraft, writeDraft } from "./drafts";
import { type ConvKey, PROBLEM_COPY } from "./file-problem-copy";
import { FormatToolbar } from "./format-toolbar";
import { PREVIEW_PART } from "./local-image-previews";
import { convMessages } from "./messages";
import { useConversationScope } from "./scope";
import { OffButton } from "./ui-helpers";
import { type Attachment, canRetry, useAttachments } from "./use-attachments";
import { useSignedOutCheck, useVerifiedKey } from "./verified-key";
import { VoiceNote } from "./voice-note";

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

/** The composer's bound catalog. */
type ConvT = ReturnType<typeof useT<ConvKey>>;

const REFUSED_COPY = {
  noText: "formatNoText",
  code: "formatInCode",
  cutBlock: "formatCutBlock",
  listBlock: "formatListBlock",
  linkSpan: "formatLinkSpan",
  linkBrackets: "formatLinkBrackets",
  marks: "formatMarks",
} as const satisfies Record<Refusal, ConvKey>;

/** Whole seconds until `at`, ticking each second while there are any; 0 once it has passed. */
export function useSecondsUntil(at: number | undefined): number {
  const left = () => (at === undefined ? 0 : Math.max(0, Math.ceil((at - Date.now()) / 1000)));
  const [seconds, setSeconds] = useState(left);
  // biome-ignore lint/correctness/useExhaustiveDependencies: `left` reads only `at`
  useEffect(() => {
    setSeconds(left());
    if (at === undefined || at <= Date.now()) return;
    const timer = setInterval(() => {
      const now = left();
      setSeconds(now);
      if (now === 0) clearInterval(timer);
    }, 1000);
    return () => clearInterval(timer);
  }, [at]);
  return seconds;
}

/** Why a file is not attached, always in the app's own words. */
const problemCopy = (t: ConvT, certificate: CertificateCopy, file: Attachment) => {
  const problem = file.problem ?? "failed";
  // Only this one asks to check the connection; the others say what is wrong with the file.
  return problem === "failed" ? certificate.body(t(PROBLEM_COPY[problem])) : t(PROBLEM_COPY[problem]);
};

type CertificateCopy = ReturnType<typeof useCertificateCopy>;

const percentOf = (file: Attachment) => (file.size > 0 ? Math.min(100, Math.floor((file.sent / file.size) * 100)) : 0);

/** One attached file: its name, size and state, with Stop, Retry or Remove. */
export function FileChip({
  file,
  content,
  onRemove,
  onRetry,
}: {
  file: Attachment;
  /** The file's bytes, when it can still be previewed before sending. */
  content?: File;
  onRemove(): void;
  onRetry(): void;
}) {
  const t = useT(convMessages);
  const locale = useLocale();
  const certificate = useCertificateCopy();
  const moving = file.state === "waiting" || file.state === "uploading" || file.state === "finishing";
  const percent = percentOf(file);
  // A rate-limited file, failed or queued by an early Retry, says when it can go again.
  const wait = useSecondsUntil(file.retryAt);
  const status =
    file.state === "waiting"
      ? wait > 0
        ? t("fileRetryIn", { seconds: wait })
        : t("fileWaiting")
      : file.state === "uploading"
        ? t("fileUploading", { percent })
        : file.state === "finishing"
          ? t("fileFinishing")
          : file.state === "ready"
            ? t("fileReady")
            : problemCopy(t, certificate, file);
  return (
    <li className={`cv-file${file.state === "failed" ? " cv-file-bad" : ""}`} data-file={file.id}>
      <div className="grow" style={{ minWidth: 0 }}>
        <div className="cv-file-name" title={file.name}>
          {file.name}
        </div>
        <div className="small muted">
          {formatBytes(file.size, locale)} · {status}
          {file.state === "failed" && wait > 0 && <> · {t("fileRetryIn", { seconds: wait })}</>}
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
      {content && <AttachedPreview file={content} name={file.name} />}
      {canRetry(file) && (
        <button
          type="button"
          className="btn btn-sm"
          aria-label={wait > 0 ? t("retryUploadIn", { name: file.name, seconds: wait }) : t("retryUpload", { name: file.name })}
          onClick={onRetry}
        >
          {t("retry")}
        </button>
      )}
      <button
        type="button"
        className="btn-g btn-sm"
        data-remove=""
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
 * What the polite live region says about each file: progress at each quarter, Ready, and
 * why it failed. Returns the new lines and the milestone each file has reached.
 */
function announcements(
  items: readonly Attachment[],
  said: ReadonlyMap<string, string>,
  t: ConvT,
  certificate: CertificateCopy,
): { lines: string[]; reached: Map<string, string> } {
  const lines: string[] = [];
  const reached = new Map<string, string>();
  for (const f of items) {
    const quarter = Math.floor(percentOf(f) / 25) * 25;
    const mark =
      f.state === "ready"
        ? "ready"
        : f.state === "failed"
          ? `failed:${f.problem ?? "failed"}`
          : f.state === "uploading" && quarter > 0 && quarter < 100
            ? `at:${quarter}`
            : (said.get(f.id) ?? "");
    reached.set(f.id, mark);
    if (mark === said.get(f.id) || mark === "") continue;
    if (mark === "ready") lines.push(t("announceReady", { name: f.name }));
    else if (mark.startsWith("failed:")) lines.push(t("announceFailed", { name: f.name, reason: problemCopy(t, certificate, f) }));
    else lines.push(t("announceProgress", { name: f.name, percent: quarter }));
  }
  return { lines, reached };
}

/**
 * Message composer. Enter sends, Shift+Enter adds a line, and IME composition (Vietnamese
 * Telex/VNI) is never interrupted. While an agent answers, Send becomes Stop.
 *
 * Where the server offers attachments (`attachments` live), files are added with Attach,
 * by pasting or by dropping them on the composer, and upload at once. A message with files
 * goes only once every file is uploaded and it has words: the server takes no file alone.
 * A long paste stays in the field and is offered as a text file instead. An address pasted
 * over selected words links them. Mod+Shift+V pastes plainly, with neither.
 *
 * Format commands (`composer-format.ts`) come from their shortcuts, or from a toolbar that
 * stays closed until asked for, so a narrow composer keeps its room for text.
 */
export function Composer({
  draftKey: localKey,
  placeholder,
  onSend,
  running,
  onStop,
  agents,
  referenceAgents,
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
  referenceAgents?: ComposerItem[];
  apps?: ComposerItem[];
  onOpenApp?(id: string): void;
  /** DM style: a one-line text field, formatting and Send; no agents, mini-apps or files. */
  minimal?: boolean;
}) {
  const t = useT(convMessages);
  const certificate = useCertificateCopy();
  const scopedKey = `${useConversationScope()}|${localKey}`;
  const verified = useVerifiedKey(localKey);
  const previewOwner = useVerifiedKey(PREVIEW_PART);
  const [text, setTextState] = useState(() => peekDraft(verified, scopedKey));
  const signedOut = useSignedOutCheck(verified);
  const setText = (v: string) => {
    if (signedOut()) return;
    setTextState(v);
    writeDraft(verified, scopedKey, v);
  };
  const [menu, setMenu] = useState<"agent" | "app" | null>(null);
  const area = useRef<HTMLTextAreaElement>(null);
  const references = useReferences(area, scopedKey, text, minimal ? undefined : referenceAgents, minimal ? undefined : apps);
  const picker = useRef<HTMLInputElement>(null);
  const menuId = useId();
  const hintId = useId();
  // Visible hint and tooltip with this platform's key labels; screen readers get key names in words.
  const newLine = t("shiftEnter", { key: formatShortcut("Shift+Enter") });
  const spokenHint = `${t("enterToSend", { key: spokenShortcut("Enter") })}. ${t("shiftEnter", { key: spokenShortcut("Shift+Enter") })}`;
  const { transport, platform } = useRuntime();
  // Files only where the server offers them; a refused upload has the map read again.
  const attachOn = useAvailability("attachments") === "live" && !minimal;
  const files = useAttachments(transport, scopedKey);
  const [dragging, setDragging] = useState(false);
  const attachButton = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLUListElement>(null);
  // Turned off with files attached: the server would refuse the message, so it waits until
  // they are removed, and says so, instead of failing on Send.
  const filesBlock =
    files.items.length === 0
      ? null
      : !attachOn
        ? "filesOffNow"
        : !text.trim()
          ? "filesNeedText"
          : files.busy
            ? "filesUploading"
            : files.failed
              ? "filesFailed"
              : null;
  const blocked = !text.trim() || filesBlock !== null;

  // Counted by the warnings about unsent work, like a draft.
  const slot = useId();
  useEffect(() => reportAttached(slot, verified, files.items.length), [slot, verified, files.items.length]);
  useEffect(() => () => reportAttached(slot, null, 0), [slot]);

  // Where focus goes once the list has re-rendered: a file's chip, or the attach button.
  const focusNext = useRef<{ file?: string } | null>(null);
  useEffect(() => {
    const want = focusNext.current;
    if (!want) return;
    focusNext.current = null;
    const chip = want.file ? list.current?.querySelector<HTMLElement>(`[data-file="${want.file}"] [data-remove]`) : null;
    (chip ?? attachButton.current ?? area.current)?.focus();
  });
  const removeFile = (id: string) => {
    const i = files.items.findIndex((f) => f.id === id);
    focusNext.current = { file: files.items[i + 1]?.id };
    setSaid(`${t("announceRemoved", { name: files.items[i]?.name ?? "" })}`);
    files.remove(id);
  };
  const retryFile = (id: string) => {
    // Retry's own button goes away while the file waits; focus stays on the file.
    focusNext.current = { file: id };
    files.retry(id);
  };

  // Progress at each quarter, Ready and failures, said politely once each.
  const [said, setSaid] = useState("");
  const reached = useRef(new Map<string, string>());
  useEffect(() => {
    const { lines, reached: next } = announcements(files.items, reached.current, t, certificate);
    reached.current = next;
    if (lines.length) setSaid(lines.join(". "));
  }, [files.items, t, certificate]);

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
    if (running || blocked) return;
    files.rememberSent(previewOwner);
    onSend(text, files.ready.length ? files.ready : undefined);
    setText("");
    setSnippet(null);
    files.clear();
  };
  // Off, the composer takes no drop: the window's guard refuses it (`guardFileDrops`).
  const onDrag = (e: DragEvent<HTMLDivElement>, over: boolean) => {
    if (!attachOn || !carriesFiles(e.dataTransfer)) return;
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
  const barId = useId();
  const [formatting, setFormatting] = useState(false);
  /** Why the last format was refused, and for which text: the note goes once the text is another. */
  const [refused, setRefused] = useState<{ why: Refusal; text: string } | null>(null);
  const composing = useRef(false);
  /** A format asked for in the middle of a word the input method is building: it goes after it. */
  const afterWord = useRef<Format | null>(null);
  const format = (kind: Format) => {
    const el = area.current;
    if (!el) return;
    if (composing.current) {
      // Leaving the field has the input method finish the word as it stands.
      afterWord.current = kind;
      el.blur();
      return;
    }
    const edit = formatEdit(el.value, el.selectionStart, el.selectionEnd, kind);
    if (edit) applyEdit(el, edit);
    else el.focus();
    setRefused(edit ? null : { why: refusalOf(el.value, el.selectionStart, el.selectionEnd, kind), text: el.value });
  };
  const p = useT(pasteMessages);
  /** The last long paste, offered as a file for as long as the field holds it. */
  const [snippet, setSnippet] = useState<{ text: string; at: number; key: string } | null>(null);
  // None while the message holds every file it can: taking the text out would then lose it.
  const offered =
    attachOn && files.items.length < MAX_MEDIA_FILES && snippet?.key === scopedKey && text.includes(snippet.text) ? snippet : null;
  /** Set by Mod+Shift+V for the paste it makes. */
  const plainPaste = useRef(false);
  const attachSnippet = () => {
    const el = area.current;
    if (!el || !offered) return;
    // Where it was pasted, or wherever typing before it has moved it to.
    const from = el.value.startsWith(offered.text, offered.at) ? offered.at : el.value.indexOf(offered.text);
    if (from < 0) return;
    const name = snippetName(files.items.map((f) => f.name));
    files.add([new File([offered.text], name, { type: "text/plain" })]);
    setSnippet(null);
    // One edit, so undo brings the text back.
    applyEdit(el, { from, to: from + offered.text.length, text: "", start: from, end: from });
  };
  const keepText = () => {
    setSnippet(null);
    area.current?.focus();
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
          if (!attachOn || !carriesFiles(e.dataTransfer)) return;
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
          <ul ref={list} className="cv-files" aria-label={t("attachedFiles")}>
            {files.items.map((f) => (
              <FileChip
                key={f.id}
                file={f}
                content={files.fileOf(f.id)}
                onRemove={() => removeFile(f.id)}
                onRetry={() => retryFile(f.id)}
              />
            ))}
          </ul>
        )}
        {/* Always present, so a screen reader hears each change; only the words change. */}
        <div className="sr" aria-live="polite" data-testid="files-said">
          {said}
        </div>
        <div className="small" role="alert" style={{ color: "var(--danger)", display: files.tooMany ? undefined : "none" }}>
          {files.tooMany ? t("tooManyFiles") : ""}
        </div>
        <DraftNotSaved draftKey={verified} text={text} />
        <div className="row cv-write">
          <label className="grow">
            <span className="sr">{t("messageLabel")}</span>
            <textarea
              ref={area}
              className="grow"
              rows={minimal ? 1 : 2}
              value={text}
              placeholder={placeholder}
              aria-describedby={references.controls ? `${references.controls}-hint` : hintId}
              aria-autocomplete={references.controls ? "list" : undefined}
              aria-controls={references.controls}
              aria-activedescendant={references.selected}
              onBlur={references.close}
              onSelect={(e) => references.moved(e.currentTarget)}
              onChange={(e) => {
                setText(e.target.value);
                if (!composing.current) references.update(e.currentTarget);
                setRefused(null);
              }}
              onCompositionStart={() => {
                references.close();
                composing.current = true;
              }}
              onCompositionEnd={(e) => {
                references.update(e.currentTarget);
                composing.current = false;
                const kind = afterWord.current;
                afterWord.current = null;
                // Once the browser has put the finished word in the field.
                if (kind) setTimeout(() => format(kind));
              }}
              onPaste={(e) => {
                const plain = plainPaste.current;
                plainPaste.current = false;
                const pasted = [...e.clipboardData.files];
                // Text with a picture of itself (a spreadsheet or document copy) pastes as text.
                if (attachOn && pasted.length && ![...e.clipboardData.types].includes("text/plain")) {
                  e.preventDefault();
                  files.add(pasted);
                  return;
                }
                if (plain || composing.current || ![...e.clipboardData.types].includes("text/plain")) return;
                const words = e.clipboardData.getData("text/plain");
                const el = e.currentTarget;
                const link = pasteLinkEdit(el.value, el.selectionStart, el.selectionEnd, words);
                if (link) {
                  e.preventDefault();
                  applyEdit(el, link);
                  return;
                }
                // It goes into the field as usual: nothing is lost if the offer is ignored.
                if (attachOn && files.items.length < MAX_MEDIA_FILES && isSnippet(words))
                  setSnippet({ text: asTyped(words), at: el.selectionStart, key: scopedKey });
              }}
              onKeyUp={() => {
                plainPaste.current = false;
              }}
              onKeyDown={(e) => {
                if (composing.current || isComposingKey(e.nativeEvent) || references.key(e)) return;
                plainPaste.current = e.shiftKey && (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "v";
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  if (!e.repeat) submit();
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
              style={{ width: "100%", border: 0, outline: 0, background: "transparent", color: "inherit", font: "inherit" }}
            />
          </label>
          <button
            type="button"
            className="chip chip-n cv-format-toggle"
            // Starts with the letters it shows, so voice control finds it by them.
            aria-label={`Aa, ${t("formatBar")}`}
            title={t("formatBar")}
            aria-expanded={formatting}
            aria-controls={formatting ? barId : undefined}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => setFormatting(!formatting)}
          >
            Aa
          </button>
        </div>
        {/* Always present, so a screen reader hears the words arrive. */}
        <div role="status" className="small muted cv-format-note">
          {refused?.text === text ? t(REFUSED_COPY[refused.why]) : ""}
        </div>
        {/* Always present, so a screen reader hears the offer arrive. */}
        <div role="status" className="small muted cv-format-note">
          {offered ? (lineCount(offered.text) > 1 ? p("longPaste", { lines: lineCount(offered.text) }) : p("longPasteOneLine")) : ""}
        </div>
        {offered && (
          <div className="row wrap" style={{ gap: 6 }}>
            <button type="button" className="btn btn-sm" onClick={attachSnippet}>
              {p("attachSnippet")}
            </button>
            <button type="button" className="btn-g btn-sm" onClick={keepText}>
              {p("keepText")}
            </button>
          </div>
        )}
        {formatting && <FormatToolbar id={barId} area={area} onFormat={format} />}
        {references.list}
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
              {attachOn && verified && files.items.length < MAX_MEDIA_FILES && (
                <VoiceNote
                  key={JSON.stringify([verified, scopedKey])}
                  attach={(file) => {
                    if (!signedOut()) files.add([file]);
                  }}
                />
              )}
              {attachOn ? (
                <>
                  <button
                    ref={attachButton}
                    type="button"
                    className="chip chip-n"
                    title={t("attachFiles")}
                    onClick={() => picker.current?.click()}
                  >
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
          <span id={hintId} className="small muted cv-hint" style={{ marginLeft: "auto" }} title={newLine} aria-live="polite">
            {filesBlock ? (
              t(filesBlock)
            ) : (
              <>
                <span aria-hidden="true">{t("enterToSend", { key: formatShortcut("Enter") })}</span>
                <span className="sr">{spokenHint}</span>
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
              disabled={blocked}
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
