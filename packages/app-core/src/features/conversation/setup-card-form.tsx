import { MAX_MEDIA_BYTES, SETUP_FREE_TEXT_MAX, type SetupResponse } from "@dewee/core";
import { type FormEvent, type ReactNode, useId, useRef, useState } from "react";
import { useAvailability, useLocale, useRuntime, useT } from "../../runtime";
import { formatBytes } from "../start/build-info";
import { FileChip } from "./composer";
import type { SetupAsk } from "./setup-card";
import { setupCardMessages } from "./setup-card-messages";
import { useAttachments } from "./use-attachments";

type Ask<K extends SetupAsk["kind"]> = Extract<SetupAsk, { kind: K }>;

/** What every form shares: `submit` is the send button's place, which a check may take over. */
interface FormProps {
  /** An answer is on its way, being checked or held: presses and changes do nothing. */
  busy: boolean;
  onRespond(response: SetupResponse): void;
  /** Replaces the form's own buttons (Check again), keeping what the person entered. */
  instead?: ReactNode;
}

/** A button that stays focusable while it cannot be pressed, and says why through `describedBy`. */
function Press({
  off,
  kind = "submit",
  children,
  onPress,
}: {
  off: boolean;
  kind?: "submit" | "button";
  children: ReactNode;
  onPress?(): void;
}) {
  return (
    <button
      type={kind}
      className={kind === "submit" ? "btn-p btn-sm" : "btn btn-sm"}
      aria-disabled={off || undefined}
      style={off ? { opacity: 0.55, cursor: "default" } : undefined}
      onClick={(e) => {
        if (off) e.preventDefault();
        else onPress?.();
      }}
    >
      {children}
    </button>
  );
}

const NONE = "";

function ChoiceForm({ ask, labelledBy, busy, onRespond, instead }: FormProps & { ask: Ask<"choice_request">; labelledBy: string }) {
  const t = useT(setupCardMessages);
  const id = useId();
  const [picked, setPicked] = useState<string[]>(ask.suggested);
  const [text, setText] = useState("");
  const typed = text.trim();
  // An option that is no longer offered (the card was read again) is never sent.
  const selected = ask.options.filter((o) => picked.includes(o.id)).map((o) => o.id);
  const ready = selected.length > 0 || typed !== "";
  const choices = ask.multi || !ask.freeText ? ask.options : [...ask.options, { id: NONE, label: t("noneOfThese"), description: "" }];
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (busy || !ready) return;
    onRespond({ ...(selected.length ? { selected } : {}), ...(typed ? { free_text: typed } : {}) });
  };
  return (
    <form className="col" onSubmit={submit}>
      <fieldset className="col" aria-labelledby={labelledBy} style={{ border: 0, margin: 0, padding: 0, gap: 4, minWidth: 0 }}>
        {choices.map((o) => {
          const on = o.id === NONE ? selected.length === 0 : selected.includes(o.id);
          return (
            <label
              key={o.id}
              className="row"
              style={{ alignItems: "flex-start", minHeight: "var(--row-min-height, 32px)", padding: "4px 0" }}
            >
              <input
                type={ask.multi ? "checkbox" : "radio"}
                name={id}
                checked={on}
                aria-describedby={o.description ? `${id}-${o.id}` : undefined}
                style={{ marginTop: 3, flex: "none" }}
                onChange={() => {
                  if (busy) return;
                  if (ask.multi) setPicked(on ? selected.filter((x) => x !== o.id) : [...selected, o.id]);
                  else setPicked(o.id === NONE ? [] : [o.id]);
                }}
              />
              <span style={{ minWidth: 0, overflowWrap: "anywhere" }}>
                {o.label}
                {o.description && (
                  <span id={`${id}-${o.id}`} className="small sub" style={{ display: "block" }}>
                    {o.description}
                  </span>
                )}
              </span>
            </label>
          );
        })}
      </fieldset>
      {ask.freeText && (
        <div className="field">
          <label htmlFor={`${id}-text`}>{t("ownAnswer")}</label>
          <textarea
            id={`${id}-text`}
            className="input"
            rows={2}
            maxLength={SETUP_FREE_TEXT_MAX}
            value={text}
            aria-describedby={`${id}-hint`}
            onChange={(e) => {
              if (!busy) setText(e.target.value);
            }}
          />
          <span id={`${id}-hint`} className="small muted">
            {t("noSecrets")}
          </span>
        </div>
      )}
      <div className="row wrap">{instead ?? <Press off={busy || !ready}>{t("sendAnswer")}</Press>}</div>
    </form>
  );
}

function CommandForm({ ask, busy, onRespond, instead }: FormProps & { ask: Ask<"command_preview"> }) {
  const t = useT(setupCardMessages);
  return (
    <div className="col">
      {ask.description && <div style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{ask.description}</div>}
      <section
        // biome-ignore lint/a11y/noNoninteractiveTabindex: a long command scrolls, and the keyboard must be able to scroll it
        tabIndex={0}
        aria-label={t("command")}
        style={{ padding: 10, border: "1px solid var(--rule)", borderRadius: 8, maxHeight: 220, overflow: "auto" }}
      >
        <pre style={{ margin: 0, whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
          <code>{ask.command || t("commandCut")}</code>
        </pre>
      </section>
      {!ask.runnable && <div className="small sub">{t("commandNotRunnable")}</div>}
      <div className="row wrap">
        {instead ?? (
          <>
            {ask.runnable && (
              <Press off={busy} onPress={() => onRespond({ decision: "confirm" })}>
                {t("confirmCommand")}
              </Press>
            )}
            <Press off={busy} kind="button" onPress={() => onRespond({ decision: "cancel" })}>
              {t("cancelCommand")}
            </Press>
          </>
        )}
      </div>
    </div>
  );
}

const TEST_FAILURES = [
  "target_not_found",
  "verification_failed",
  "model_unknown",
  "model_refused",
  "model_price_unknown",
  "usage_limit_reached",
  "provider_billing",
  "provider_not_ready",
  "connection_failed",
  "binary_not_installed",
  "credential_missing",
  "policy_denied",
  "probe_not_observed",
  "channel_starting",
  "channel_not_running",
  "inbound_not_verified",
  "check_unavailable",
  "config_invalid",
] as const;

function TestForm({ ask, failed, busy, onRespond, instead }: FormProps & { ask: Ask<"connection_test">; failed?: string }) {
  const t = useT(setupCardMessages);
  const why = TEST_FAILURES.find((c) => c === failed);
  return (
    <div className="col">
      <div style={{ overflowWrap: "anywhere" }}>{t("testTarget", { name: ask.target })}</div>
      {failed !== undefined && !busy && (
        <div role="alert" className="small" style={{ color: "var(--danger-ink)" }}>
          {t("testFailed")} {t(why ? `test.${why}` : "test.other")}
        </div>
      )}
      <div className="row wrap">
        {instead ?? (
          <Press off={busy} onPress={() => onRespond({})}>
            {t(failed === undefined ? "runTest" : "testAgain")}
          </Press>
        )}
      </div>
    </div>
  );
}

/** Whether the card takes `file`: by its extension, its type or its type's family, as the server checks it. */
export function fileAccepted(accept: readonly string[], file: Pick<File, "name" | "type">): boolean {
  if (!accept.length) return true;
  const name = file.name.toLowerCase();
  const type = file.type.toLowerCase();
  return accept.some((raw) => {
    const a = raw.toLowerCase();
    if (a.startsWith(".")) return name.endsWith(a);
    return a.endsWith("/*") ? type.startsWith(a.slice(0, -1)) : type === a;
  });
}

function UploadForm({ ask, cardId, busy, onRespond, instead }: FormProps & { ask: Ask<"upload_request">; cardId: string }) {
  const t = useT(setupCardMessages);
  const locale = useLocale();
  const { transport } = useRuntime();
  const files = useAttachments(transport, cardId);
  const input = useRef<HTMLInputElement>(null);
  const [refused, setRefused] = useState<string | null>(null);
  const limit = Math.min(ask.maxBytes, MAX_MEDIA_BYTES);
  const full = !ask.multiple && files.items.length > 0;
  const add = (added: File[]) => {
    const wrong = added.find((f) => !fileAccepted(ask.accept, f));
    const large = added.find((f) => f.size > limit);
    if (!ask.multiple && added.length > 1) return setRefused(t("oneFile"));
    if (wrong) return setRefused(t("fileKind", { name: wrong.name }));
    if (large) return setRefused(t("fileSize", { name: large.name, size: formatBytes(limit, locale) }));
    setRefused(null);
    files.add(added);
  };
  const ready = files.ready.length > 0 && !files.busy && !files.failed;
  return (
    <div className="col">
      <div className="small sub">
        {t(ask.multiple ? "uploadMany" : "uploadOne", { size: formatBytes(limit, locale) })}
        {ask.accept.length > 0 && <> {t("uploadKinds", { kinds: ask.accept.join(", ") })}</>}
      </div>
      {files.items.length > 0 && (
        <ul className="cv-files" aria-label={t("chosenFiles")}>
          {files.items.map((f) => (
            <FileChip
              key={f.id}
              file={f}
              onRetry={() => files.retry(f.id)}
              onRemove={() => {
                if (busy) return;
                files.remove(f.id);
                input.current?.parentElement?.querySelector("button")?.focus();
              }}
            />
          ))}
        </ul>
      )}
      <div role="alert" className="small" style={{ color: "var(--danger-ink)" }}>
        {refused ?? (files.tooMany ? t("tooManyFiles") : "")}
      </div>
      <div className="row wrap">
        <input
          ref={input}
          type="file"
          hidden
          data-testid="setup-files"
          multiple={ask.multiple}
          accept={ask.accept.join(",") || undefined}
          onChange={(e) => {
            const chosen = [...(e.target.files ?? [])];
            e.target.value = "";
            if (!busy && chosen.length) add(chosen);
          }}
        />
        <Press off={busy || full} kind="button" onPress={() => input.current?.click()}>
          {t(ask.multiple ? "chooseFiles" : "chooseFile")}
        </Press>
        {instead ?? (
          <Press off={busy || !ready} onPress={() => onRespond({ files: files.ready.map((r) => r.path) })}>
            {t("sendFiles")}
          </Press>
        )}
      </div>
    </div>
  );
}

/** Whether this app can take the answer a card asks for now: files also need chat uploads. */
export function useAnswerable(ask: SetupAsk | undefined): boolean {
  const uploads = useAvailability("attachments") === "live";
  return !!ask && (ask.kind !== "upload_request" || uploads);
}

/** The fields a card asks for. Everything typed, picked or uploaded lives here, in memory only. */
export function SetupCardForm(props: FormProps & { ask: SetupAsk; cardId: string; labelledBy: string; testFailed?: string }) {
  const { ask, cardId, labelledBy, testFailed, ...form } = props;
  switch (ask.kind) {
    case "choice_request":
      return <ChoiceForm ask={ask} labelledBy={labelledBy} {...form} />;
    case "command_preview":
      return <CommandForm ask={ask} {...form} />;
    case "connection_test":
      return <TestForm ask={ask} failed={testFailed} {...form} />;
    case "upload_request":
      return <UploadForm ask={ask} cardId={cardId} {...form} />;
  }
}
