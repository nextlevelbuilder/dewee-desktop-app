import { Icon } from "@dewee/ui";
import { type KeyboardEvent, useEffect, useId, useRef, useState } from "react";
import { useT } from "../../runtime";
import { convMessages } from "./messages";
import { onScopeChange, useConversationScope } from "./scope";
import { OffButton } from "./ui-helpers";
import { keyBelongsTo, onSignOut, useVerifiedKey } from "./verified-key";

/**
 * Drafts survive navigation within this app session; they are never written to storage.
 *
 * - Under a verified identity (`useVerifiedKey`: server, account, user, workspace and the
 *   conversation) a draft is kept across workspace and account switches and comes back
 *   with its own workspace; it is never shown under another. A session that expires or is
 *   revoked keeps them hidden until the same identity signs in again. Only signing the
 *   account out on purpose drops its drafts.
 * - Without one, drafts are keyed by the shell's workspace and account only, so they are
 *   not kept across a switch: any switch drops them.
 */
const keptDrafts = new Map<string, string>();
const scopedDrafts = new Map<string, string>();
onSignOut((account) => {
  for (const key of [...keptDrafts.keys()]) if (keyBelongsTo(key, account)) keptDrafts.delete(key);
});
onScopeChange(() => scopedDrafts.clear());

/**
 * The draft for a conversation. When the identity has just become verified (the sign-in
 * adapter finished loading, say), text typed before under the same account, workspace and
 * conversation moves to the verified key: the verified key requires the shell's account
 * and workspace to match, so it is the same identity, and nothing typed is lost.
 */
function readDraft(verified: string | null, scopedKey: string): string {
  if (!verified) return scopedDrafts.get(scopedKey) ?? "";
  const earlier = scopedDrafts.get(scopedKey);
  if (earlier !== undefined) {
    // The text typed most recently wins.
    scopedDrafts.delete(scopedKey);
    keptDrafts.set(verified, earlier);
  }
  return keptDrafts.get(verified) ?? "";
}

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

/**
 * Message composer. Enter sends, Shift+Enter adds a line, and IME composition (Vietnamese
 * Telex/VNI) is never interrupted. While an agent answers, Send becomes Stop.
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
  onSend(text: string): void;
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
  const draftKey = verified ?? scopedKey;
  const [text, setTextState] = useState(() => readDraft(verified, scopedKey));
  const setText = (v: string) => {
    setTextState(v);
    const drafts = verified ? keptDrafts : scopedDrafts;
    if (v) drafts.set(draftKey, v);
    else drafts.delete(draftKey);
  };
  const [menu, setMenu] = useState<"agent" | "app" | null>(null);
  const area = useRef<HTMLTextAreaElement>(null);
  const menuId = useId();
  const hintId = useId();

  // biome-ignore lint/correctness/useExhaustiveDependencies: `draftKey` determines both inputs
  useEffect(() => setTextState(readDraft(verified, scopedKey)), [draftKey]);

  const submit = () => {
    if (running || !text.trim()) return;
    onSend(text);
    setText("");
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
      <div className="card col" style={{ padding: "10px 12px", gap: 8, borderColor: "var(--rule-strong)", position: "relative" }}>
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
              <OffButton className="chip chip-n" reason={t("attachOffTitle")}>
                {t("attachOff")}
              </OffButton>
            </>
          )}
          <span id={hintId} className="small muted cv-hint" style={{ marginLeft: "auto" }} title={t("shiftEnter")}>
            {t("enterToSend")}
            <span className="sr">. {t("shiftEnter")}</span>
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
              disabled={!text.trim()}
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
