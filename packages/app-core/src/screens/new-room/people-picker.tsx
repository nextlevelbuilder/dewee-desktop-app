import { Icon } from "@dewee/ui";
import { useId, useState } from "react";
import { AuthorAvatar } from "../../features/conversation/message-item";
import { useT } from "../../runtime";
import { isComposingKey } from "../../shared/composing-key";
import { newRoomMessages } from "./messages";

/** Searchable people picker (combobox + listbox) with removable chips. */
export function PeoplePicker({ options, value, onChange }: { options: string[]; value: string[]; onChange(next: string[]): void }) {
  const t = useT(newRoomMessages);
  const [q, setQ] = useState("");
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const listId = useId();
  const inputId = useId();
  const needle = q.trim().toLocaleLowerCase("vi");
  const matches = options.filter((o) => !value.includes(o) && o.toLocaleLowerCase("vi").includes(needle));
  const pick = (name: string | undefined) => {
    if (!name) return;
    onChange([...value, name]);
    setQ("");
    setActive(0);
  };

  return (
    <div className="field" style={{ position: "relative" }}>
      <label htmlFor={inputId}>{t("people")}</label>
      <div className="input row wrap" style={{ gap: 6, padding: "6px 8px" }}>
        {value.map((name) => (
          <span key={name} className="chip chip-n" style={{ gap: 6 }}>
            <AuthorAvatar author={{ kind: "person", name }} small />
            {name}
            <button
              type="button"
              className="btn-g"
              style={{ padding: 0 }}
              aria-label={t("remove", { name })}
              onClick={() => onChange(value.filter((v) => v !== name))}
            >
              <Icon name="close" size={12} />
            </button>
          </span>
        ))}
        <input
          id={inputId}
          role="combobox"
          aria-expanded={open && matches.length > 0}
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={open && matches[active] ? `${listId}-${active}` : undefined}
          placeholder={t("peopleSearch")}
          value={q}
          className="grow"
          style={{ border: 0, outline: 0, background: "transparent", minWidth: 120, color: "inherit", font: "inherit" }}
          onFocus={() => setOpen(true)}
          onBlur={() => setTimeout(() => setOpen(false), 120)}
          onChange={(e) => {
            setQ(e.target.value);
            setOpen(true);
            setActive(0);
          }}
          onKeyDown={(e) => {
            // Backspace stays: it only acts while the field is empty, and Android can mark any key as composing.
            if (e.key !== "Backspace" && isComposingKey(e.nativeEvent)) return;
            if (e.key === "ArrowDown") {
              e.preventDefault();
              setOpen(true);
              setActive((a) => Math.min(a + 1, matches.length - 1));
            } else if (e.key === "ArrowUp") {
              e.preventDefault();
              setActive((a) => Math.max(a - 1, 0));
            } else if (e.key === "Enter" && open && matches.length) {
              e.preventDefault();
              pick(matches[active]);
            } else if (e.key === "Escape" && open) {
              e.preventDefault();
              setOpen(false);
            } else if (e.key === "Backspace" && !q && value.length) {
              onChange(value.slice(0, -1));
            }
          }}
        />
      </div>
      {open && (needle || matches.length > 0) && (
        <div
          id={listId}
          role="listbox"
          aria-label={t("people")}
          className="card float cv-menu"
          style={{ top: "100%", bottom: "auto", margin: "4px 0 0" }}
        >
          {matches.length === 0 && (
            <div className="small muted" style={{ padding: 8 }}>
              {t("peopleNone", { q })}
            </div>
          )}
          {matches.map((name, i) => (
            <div
              key={name}
              id={`${listId}-${i}`}
              role="option"
              tabIndex={-1}
              aria-selected={i === active}
              className={i === active ? "list-i on" : "list-i"}
              onMouseDown={(e) => {
                e.preventDefault();
                pick(name);
              }}
              onMouseEnter={() => setActive(i)}
            >
              <AuthorAvatar author={{ kind: "person", name }} small />
              {name}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
