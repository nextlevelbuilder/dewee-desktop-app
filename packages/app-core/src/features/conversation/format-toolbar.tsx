import { ariaKeyShortcut, formatShortcut, Icon, type IconName } from "@dewee/ui";
import { type KeyboardEvent, type RefObject, useRef, useState, useSyncExternalStore } from "react";
import { useT } from "../../runtime";
import { shellMessages } from "../../shell/messages";
import { COMPOSER_SHORTCUTS } from "../../shell/shortcut-registry";
import { activeFormats, type Format } from "./composer-format";
import { convMessages } from "./messages";

/** Letters for the marks everyone knows by them, icons for the rest. */
const BUTTONS: readonly { format: Format; icon?: IconName; letter?: string }[] = [
  { format: "bold", letter: "B" },
  { format: "italic", letter: "I" },
  { format: "strike", letter: "S" },
  { format: "code", icon: "code" },
  { format: "link", icon: "link" },
  { format: "quote", icon: "quote" },
  { format: "bullets", icon: "bullets" },
  { format: "numbers", icon: "numbers" },
  { format: "codeblock", icon: "codeblock" },
];

const onSelection = (changed: () => void) => {
  document.addEventListener("selectionchange", changed);
  return () => document.removeEventListener("selectionchange", changed);
};

/**
 * The composer's format buttons, as one tab stop: Left, Right, Home and End move between
 * them. A press never takes focus from the text field, so a phone keeps its keyboard up.
 */
export function FormatToolbar({
  id,
  area,
  onFormat,
}: {
  id: string;
  area: RefObject<HTMLTextAreaElement | null>;
  onFormat(format: Format): void;
}) {
  const t = useT(convMessages);
  const shell = useT(shellMessages);
  const bar = useRef<HTMLDivElement>(null);
  const [stop, setStop] = useState(0);
  // Read again on each render too, so typing and formatting keep the pressed buttons right.
  const selection = useSyncExternalStore(onSelection, () => `${area.current?.selectionStart ?? 0}:${area.current?.selectionEnd ?? 0}`);
  const [start = 0, end = 0] = selection.split(":").map(Number);
  const on = activeFormats(area.current?.value ?? "", start, end);
  const onKey = (e: KeyboardEvent) => {
    const last = BUTTONS.length - 1;
    const to = { ArrowRight: stop === last ? 0 : stop + 1, ArrowLeft: stop === 0 ? last : stop - 1, Home: 0, End: last }[e.key];
    if (to === undefined) return;
    e.preventDefault();
    setStop(to);
    bar.current?.querySelectorAll("button")[to]?.focus();
  };
  return (
    <div ref={bar} id={id} role="toolbar" tabIndex={-1} aria-label={t("formatBar")} className="cv-format" onKeyDown={onKey}>
      {BUTTONS.map(({ format, icon, letter }, i) => {
        const binding = format === "codeblock" ? null : COMPOSER_SHORTCUTS[format];
        const name = binding ? shell(binding.label) : t("formatCodeBlock");
        return (
          <button
            key={format}
            type="button"
            className={`btn-g cv-format-btn cv-format-${format}`}
            tabIndex={i === stop ? 0 : -1}
            aria-label={name}
            aria-pressed={on.has(format)}
            aria-keyshortcuts={binding ? ariaKeyShortcut(binding.keys) : undefined}
            title={binding ? `${name} (${formatShortcut(binding.keys)})` : name}
            onFocus={() => setStop(i)}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => onFormat(format)}
          >
            {icon ? <Icon name={icon} size={16} /> : <span aria-hidden="true">{letter}</span>}
          </button>
        );
      })}
    </div>
  );
}
