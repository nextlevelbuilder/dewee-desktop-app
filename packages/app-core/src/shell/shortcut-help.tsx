import { Button, Dialog, detectShortcutPlatform, formatShortcut, Kbd, type ShortcutPlatform } from "@dewee/ui";
import { useId } from "react";
import { type Platform, useAvailability, useRuntime, useT } from "../runtime";
import { STOP_SHORTCUT } from "./device-control";
import { shellMessages } from "./messages";

type ShellKey = keyof (typeof shellMessages)["en"];

interface ShortcutRow {
  /** Platform-neutral shortcuts (see `formatShortcut`); several mean "any of these keys". */
  keys: readonly string[];
  label: ShellKey;
}

interface ShortcutGroup {
  title: ShellKey;
  rows: readonly ShortcutRow[];
}

export interface ShortcutContext {
  /** Where the app runs: the desktop app adds its macOS app menu. */
  host: Platform;
  platform: ShortcutPlatform;
  /** The search screen can be opened (live or demo), so its keys work. */
  search: boolean;
}

/**
 * The app's global and screen shortcuts that work here, written once in platform-neutral
 * form and formatted per platform. Keys local to one widget pattern (Home/End in a menu,
 * Left/Right in tabs, Backspace in the people picker) follow that pattern and are not
 * listed; nor are shortcuts on controls that are off in this build, or on a screen this
 * server does not offer.
 */
export function shortcutGroups({ host, platform, search }: ShortcutContext): ShortcutGroup[] {
  const groups: ShortcutGroup[] = [
    {
      title: "scGroupGeneral",
      rows: [
        { keys: ["Mod+K"], label: "scPalette" },
        { keys: ["?"], label: "scHelp" },
        { keys: [STOP_SHORTCUT], label: "scStop" },
        { keys: ["Esc"], label: "scClose" },
      ],
    },
    {
      title: "scGroupLists",
      rows: [
        { keys: ["Up", "Down"], label: "scMove" },
        { keys: ["Enter"], label: "scChoose" },
      ],
    },
    {
      title: "scGroupMessages",
      rows: [
        { keys: ["Enter"], label: "scSend" },
        { keys: ["Shift+Enter"], label: "scNewLine" },
      ],
    },
  ];
  if (search) groups.push({ title: "scGroupSearch", rows: [{ keys: ["Mod+Enter"], label: "scSidePanel" }] });
  // The desktop app installs its own app menu only on macOS (Settings… and Quit).
  if (host === "desktop" && platform === "mac") {
    groups.push({
      title: "scGroupApp",
      rows: [
        { keys: ["Mod+,"], label: "scSettings" },
        { keys: ["Mod+Q"], label: "scQuit" },
      ],
    });
  }
  return groups;
}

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
  const { platform: host } = useRuntime();
  const platform = detectShortcutPlatform();
  const searchAvailability = useAvailability("search");
  const search = searchAvailability === "live" || searchAvailability === "demo";
  const id = useId();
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
      <div className="shortcut-groups">
        {shortcutGroups({ host, platform, search }).map((g) => (
          <section key={g.title} aria-labelledby={`${id}-${g.title}`}>
            <h3 id={`${id}-${g.title}`} className="eyebrow shortcut-group">
              {t(g.title)}
            </h3>
            <dl className="shortcut-list">
              {g.rows.map((s) => (
                <div key={s.label} style={{ display: "contents" }}>
                  <dt>{t(s.label)}</dt>
                  <dd className="row" style={{ gap: 4 }}>
                    {s.keys.map((k) => (
                      <Kbd key={k}>{formatShortcut(k, platform)}</Kbd>
                    ))}
                  </dd>
                </div>
              ))}
            </dl>
          </section>
        ))}
      </div>
    </Dialog>
  );
}
