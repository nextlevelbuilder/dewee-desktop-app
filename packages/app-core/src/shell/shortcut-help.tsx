import { Button, Dialog, formatShortcut, Kbd } from "@dewee/ui";
import { useT } from "../runtime";
import { shellMessages } from "./messages";

/** Global shortcuts, written once in platform-neutral form and formatted per platform. */
export const GLOBAL_SHORTCUTS = [
  { keys: ["Mod+K"], label: "scPalette" },
  { keys: ["?"], label: "scHelp" },
  { keys: ["Esc"], label: "scClose" },
  { keys: ["Up", "Down"], label: "scMove" },
  { keys: ["Enter"], label: "scChoose" },
] as const;

/** True when a keystroke belongs to text entry, so single-key shortcuts must not fire. */
export function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  if (tag === "TEXTAREA" || tag === "SELECT") return true;
  if (tag !== "INPUT") return false;
  const type = (target as HTMLInputElement).type;
  return !["button", "checkbox", "radio", "range", "reset", "submit", "color", "file", "image"].includes(type);
}

export function ShortcutHelp({ open, onClose }: { open: boolean; onClose: () => void }) {
  const t = useT(shellMessages);
  return (
    <Dialog open={open} onClose={onClose} title={t("shortcuts")}>
      <div className="row" style={{ padding: "14px 16px 6px" }}>
        <h2 className="h3 grow" style={{ margin: 0 }}>
          {t("shortcuts")}
        </h2>
        <Button variant="ghost" small onClick={onClose}>
          {t("close")}
        </Button>
      </div>
      <dl className="shortcut-list">
        {GLOBAL_SHORTCUTS.map((s) => (
          <div key={s.label} style={{ display: "contents" }}>
            <dt>{t(s.label)}</dt>
            <dd className="row" style={{ gap: 4 }}>
              {s.keys.map((k) => (
                <Kbd key={k}>{formatShortcut(k)}</Kbd>
              ))}
            </dd>
          </div>
        ))}
      </dl>
    </Dialog>
  );
}
