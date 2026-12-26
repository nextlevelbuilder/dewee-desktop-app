import { searchQuery } from "@dewee/core";
import { Dialog, formatShortcut, Icon } from "@dewee/ui";
import { useId, useMemo, useState } from "react";
import { Link, useNavigate } from "react-router";
import { useAvailability, useGateReason, useRuntime, useT } from "../runtime";
import { findMatch } from "../screens/search/match";
import { isComposingKey } from "../shared/composing-key";
import { shellMessages } from "./messages";
import { RAIL_ITEMS, SETTINGS_ITEM } from "./nav";
import { GLOBAL_SHORTCUTS } from "./shortcut-registry";

interface Command {
  id: string;
  label: string;
  hint?: string;
  run(): void;
}

/**
 * Global Cmd/Ctrl+K palette (combobox + listbox pattern). Search updates as you type;
 * arrows move the active option, announced through aria-activedescendant.
 * Every page stays listed: one the server does not offer opens its explanation.
 */
export function CommandPalette({ open, onClose, onShowShortcuts }: { open: boolean; onClose: () => void; onShowShortcuts(): void }) {
  const t = useT(shellMessages);
  const navigate = useNavigate();
  const { preferences } = useRuntime();
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const listId = useId();
  const searchOn = useAvailability("search");
  const searchable = searchQuery(query);
  // The Search page, offered while it is open to this person and the query is long enough for it.
  const searchText = searchOn === "live" || searchOn === "demo" ? searchable : null;
  const searchPath = searchable ? `/search?q=${encodeURIComponent(searchable)}` : "/search";
  // Search is offered here but not to this person: say why, once they type something it would take.
  // A server without search, or one that has not answered yet, is left alone.
  const gateReason = useGateReason("search");
  const refused = searchOn === "gated" && searchable && (gateReason === "scope-required" || gateReason === "forbidden") ? gateReason : null;

  const commands = useMemo<Command[]>(() => {
    const nav = [...RAIL_ITEMS, SETTINGS_ITEM].map((r) => ({
      id: `go-${r.label}`,
      label: t("goTo", { page: t(r.label) }),
      run: () => navigate(r.to),
    }));
    const prefs = preferences.getState();
    return [
      ...nav,
      {
        id: "theme",
        label: t("toggleTheme"),
        run: () => prefs.setTheme(document.documentElement.dataset.theme === "dark" ? "light" : "dark"),
      },
      { id: "lang", label: t("toggleLanguage"), run: () => prefs.setLocale(prefs.locale === "vi" ? "en" : "vi") },
      { id: "shortcuts", label: t("shortcuts"), hint: formatShortcut(GLOBAL_SHORTCUTS.help.keys), run: onShowShortcuts },
    ];
  }, [t, navigate, preferences, onShowShortcuts]);

  // Forgives missing Vietnamese accents, as the Search page does: "cong viec" finds "Công việc".
  const matched = query.trim() ? commands.filter((c) => findMatch(c.label, query) >= 0) : commands;
  // After the matching commands, so Enter still opens a page whose name was typed.
  const results: Command[] = searchText
    ? [
        ...matched,
        {
          id: "search-workspace",
          label: t("searchWorkspaceFor", { q: searchText }),
          run: () => navigate(searchPath),
        },
      ]
    : matched;
  const optionId = (i: number) => `${listId}-opt-${i}`;
  const close = () => {
    setQuery("");
    setActive(0);
    onClose();
  };
  const pick = (c: Command | undefined) => {
    if (!c) return;
    close();
    c.run();
  };

  return (
    <Dialog open={open} onClose={close} title={t("paletteTitle")}>
      <div className="row" style={{ padding: "12px 16px", borderBottom: "1px solid var(--rule)" }}>
        <Icon name="search" size={16} strokeWidth={2} />
        <input
          className="grow"
          style={{ border: 0, outline: 0, background: "transparent", fontSize: 15 }}
          role="combobox"
          aria-expanded="true"
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={results[active] ? optionId(active) : undefined}
          placeholder={t("palettePlaceholder")}
          aria-label={t("palettePlaceholder")}
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setActive(0);
          }}
          onKeyDown={(e) => {
            // Keys that confirm an input method's composition (Vietnamese Telex, for example) are not commands.
            if (isComposingKey(e.nativeEvent)) return;
            if (e.key === "ArrowDown") {
              e.preventDefault();
              setActive((a) => Math.min(a + 1, results.length - 1));
            } else if (e.key === "ArrowUp") {
              e.preventDefault();
              setActive((a) => Math.max(a - 1, 0));
            } else if (e.key === "Enter") {
              e.preventDefault();
              pick(results[active]);
            }
          }}
        />
      </div>
      {results.length === 0 ? (
        <p className="small muted" role="status" style={{ padding: "10px 18px", margin: 0 }}>
          {t("paletteEmpty")}
        </p>
      ) : null}
      <div id={listId} role="listbox" aria-label={t("paletteResults")} style={{ padding: 8 }}>
        {results.map((c, i) => (
          // biome-ignore lint/a11y/useKeyWithClickEvents: options are chosen from the combobox input with arrows and Enter
          <div
            key={c.id}
            id={optionId(i)}
            role="option"
            tabIndex={-1}
            aria-selected={i === active}
            className={i === active ? "list-i on" : "list-i"}
            style={{ cursor: "pointer" }}
            onMouseMove={() => setActive(i)}
            onClick={() => pick(c)}
          >
            <span className="grow">{c.label}</span>
            {c.hint && <span className="kbd">{c.hint}</span>}
          </div>
        ))}
      </div>
      {/* Always in the dialog, so the reason is announced when it appears. */}
      <div role="status" aria-live="polite">
        {refused && (
          <div className="col small muted" style={{ padding: "10px 18px", borderTop: "1px solid var(--rule)", gap: 6 }}>
            <span className="row" style={{ gap: 6 }}>
              <Icon name="lock" size={12} />
              <strong>{t("searchNav")}</strong>
            </span>
            <span>
              {t(refused === "forbidden" ? "capForbiddenTitle" : "capScopeTitle")}.{" "}
              {t(refused === "forbidden" ? "capForbiddenBody" : "capScopeBody")}
            </span>
            {refused === "scope-required" && (
              <Link className="btn btn-sm" style={{ alignSelf: "flex-start" }} to="/login" state={{ from: searchPath }} onClick={close}>
                {t("signInAgain")}
              </Link>
            )}
          </div>
        )}
      </div>
    </Dialog>
  );
}
