import { Button, Dialog, detectShortcutPlatform, formatShortcut, Kbd, type ShortcutPlatform } from "@dewee/ui";
import { useId } from "react";
import { type Platform, useAvailability, useRuntime, useT } from "../runtime";
import { shellMessages } from "./messages";
import { APP_MENU_SHORTCUTS, COMPOSER_SHORTCUTS, GLOBAL_SHORTCUTS } from "./shortcut-registry";

export { isTypingTarget } from "./shortcut-registry";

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
        ...[GLOBAL_SHORTCUTS.palette, GLOBAL_SHORTCUTS.help, GLOBAL_SHORTCUTS.stop].map((b) => ({ keys: [b.keys], label: b.label })),
        ...(host === "desktop" ? [{ keys: [GLOBAL_SHORTCUTS.find.keys], label: GLOBAL_SHORTCUTS.find.label }] : []),
        { keys: [GLOBAL_SHORTCUTS.filter.keys], label: GLOBAL_SHORTCUTS.filter.label },
        // Safari on macOS keeps this key, so a browser there is not told about it.
        ...(host === "desktop" || platform === "other"
          ? [{ keys: [GLOBAL_SHORTCUTS.inspector.keys], label: GLOBAL_SHORTCUTS.inspector.label }]
          : []),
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
        ...Object.values(COMPOSER_SHORTCUTS).map((b) => ({ keys: [b.keys], label: b.label })),
      ],
    },
  ];
  const g = GLOBAL_SHORTCUTS;
  const desktop = host === "desktop";
  groups.splice(1, 0, {
    title: "scGroupMove",
    rows: [
      ...[g.sidebar, g.previous, g.next, g.previousUnread, g.nextUnread].map((b) => ({ keys: [b.keys], label: b.label })),
      // The browser keeps these keys for its own tabs, history and toolbars.
      ...(desktop ? [g.inbox, g.historyBack, g.historyForward, g.region].map((b) => ({ keys: [b.keys], label: b.label })) : []),
      ...(desktop ? [{ keys: ["Mod+1", "Mod+9"], label: "scWorkspace" as const }] : []),
    ],
  });
  if (search) groups.push({ title: "scGroupSearch", rows: [{ keys: ["Mod+Enter"], label: "scSidePanel" }] });
  // The desktop app installs its own app menu only on macOS (Settings… and Quit).
  if (host === "desktop" && platform === "mac") {
    groups.push({
      title: "scGroupApp",
      rows: [
        { keys: [APP_MENU_SHORTCUTS.settings], label: "scSettings" },
        { keys: [APP_MENU_SHORTCUTS.quit], label: "scQuit" },
      ],
    });
  }
  return groups;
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
