import { defineMessages } from "@dewee/core";
import { type KeyboardEvent, type RefObject, useId, useState } from "react";
import { useT } from "../../runtime";
import { fold } from "../../screens/search/match";
import type { ComposerItem } from "./composer";
import { applyEdit } from "./composer-format";
import { closesFence, type Fence, fenceStart } from "./markdown-text";

const messages = defineMessages({
  en: {
    stale: "That name is no longer available. Type again to refresh the list.",
    agent: "Insert an agent name as text. This keeps the current recipient.",
    app: "Insert an app name as text. The app stays closed.",
  },
  vi: {
    stale: "Tên này không còn khả dụng. Gõ lại để cập nhật danh sách.",
    agent: "Chèn tên agent dưới dạng chữ. Người nhận vẫn giữ nguyên.",
    app: "Chèn tên ứng dụng dưới dạng chữ. Ứng dụng sẽ không mở.",
  },
});

// Be conservative around Markdown. An unfinished code span or link stays literal.
function literal(prefix: string) {
  let fence: Fence | null = null;
  for (const line of prefix.split("\n")) {
    const body = line.replace(/^\s*>\s?/, "");
    if (fence) {
      if (closesFence(body, fence)) fence = null;
    } else fence = fenceStart(body);
  }
  const line = prefix.slice(prefix.lastIndexOf("\n") + 1);
  return (
    !!fence ||
    /^ {4}|^\t/.test(line) ||
    line.includes("`") ||
    line.lastIndexOf("[") > line.lastIndexOf("]") ||
    line.lastIndexOf("](") > line.lastIndexOf(")")
  );
}

export function referenceAt(value: string, caret: number) {
  if (caret < value.length && !/\s/u.test(value.charAt(caret))) return null;
  const token = /(?:^|\s)([@$])([\p{L}_][\p{L}\p{M}\p{N}_-]{0,63})?$/u.exec(value.slice(Math.max(0, caret - 131), caret));
  if (!token || literal(value.slice(0, caret))) return null;
  const query = token[2] ?? "";
  return { marker: token[1], from: caret - query.length - 1, query: fold(query) };
}

function matches(items: ComposerItem[], query: string) {
  const exact: ComposerItem[] = [];
  const prefix: ComposerItem[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    // Only plain names. A label cannot add a new line, a link, or invisible formatting.
    if (!/^[\p{L}\p{N}][\p{L}\p{M}\p{N} ._()-]{0,99}$/u.test(item.label) || seen.has(item.label)) continue;
    const name = fold(item.label);
    if (!name.startsWith(query)) continue;
    seen.add(item.label);
    (name === query ? exact : prefix).push(item);
  }
  return exact.concat(prefix).slice(0, 6);
}

/** Completion edits only the draft. No directory reads, app launches or routing on selection. */
export function useReferences(
  area: RefObject<HTMLTextAreaElement | null>,
  scope: string,
  text: string,
  agents?: ComposerItem[],
  apps?: ComposerItem[],
) {
  const t = useT(messages);
  const id = useId();
  const [active, setActive] = useState<{ scope: string; text: string; caret: number; item: ComposerItem } | null>(null);
  if (active && (active.scope !== scope || active.text !== text)) setActive(null);
  const token = active?.scope === scope && active.text === text ? referenceAt(text, active.caret) : null;
  const options = token ? matches((token.marker === "@" ? agents : apps) ?? [], token.query) : [];
  const index = options.findIndex((item) => item.id === active?.item.id && item.label === active.item.label);
  const stale = token && index < 0;
  const close = () => setActive(null);
  const update = (el: HTMLTextAreaElement) => {
    if (el.selectionStart !== el.selectionEnd || (!agents?.length && !apps?.length)) return close();
    const next = referenceAt(el.value, el.selectionStart);
    if (!next) return close();
    const first = matches((next.marker === "@" ? agents : apps) ?? [], next.query)[0];
    if (!first) return close();
    setActive({ scope, text: el.value, caret: el.selectionStart, item: first });
  };
  const moved = (el: HTMLTextAreaElement) => {
    if (el.selectionStart !== active?.caret || el.selectionEnd !== active.caret) close();
  };
  const pick = (item: ComposerItem) => {
    close();
    const el = area.current;
    if (!el || !token || !active || el.value !== text || el.selectionStart !== active.caret || el.selectionEnd !== active.caret) return;
    const replacement = token.marker + item.label + (active.caret === text.length ? " " : "");
    const end = token.from + replacement.length;
    applyEdit(el, { from: token.from, to: active.caret, text: replacement, start: end, end });
    close();
  };
  const key = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (!active || !token || event.altKey || event.metaKey || event.ctrlKey || event.shiftKey) return false;
    if (event.key === "Escape" || (stale && event.key === "Enter")) close();
    else if (event.key === "Enter") {
      const item = options[index];
      if (item && !event.repeat) pick(item);
    } else if (!stale && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
      const next = (index + (event.key === "ArrowDown" ? 1 : options.length - 1)) % options.length;
      setActive({ ...active, item: options[next]! });
      document.getElementById(`${id}-${next}`)?.scrollIntoView?.({ block: "nearest" });
    } else return false;
    event.preventDefault();
    event.stopPropagation();
    return true;
  };
  const hint = t(token?.marker === "@" ? "agent" : "app");
  const list = stale ? (
    <div role="status" className="small muted">
      {t("stale")}
    </div>
  ) : options.length ? (
    <div className="card float cv-menu" style={{ maxWidth: "100%", minWidth: 0 }}>
      <div className="small muted" id={`${id}-hint`}>
        {hint}
      </div>
      <div role="listbox" id={id} aria-label={hint}>
        {options.map((item, i) => (
          <button
            type="button"
            role="option"
            aria-selected={i === index}
            key={item.id}
            id={`${id}-${i}`}
            tabIndex={-1}
            className={i === index ? "list-i on" : "list-i"}
            style={{ width: "100%", minHeight: 44, overflowWrap: "anywhere" }}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => pick(item)}
          >
            {token?.marker}
            {item.label}
          </button>
        ))}
      </div>
    </div>
  ) : null;
  return {
    key,
    update,
    moved,
    close,
    list,
    controls: options[index] ? id : undefined,
    selected: options[index] ? `${id}-${index}` : undefined,
  };
}
