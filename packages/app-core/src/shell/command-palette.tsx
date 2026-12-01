import { Dialog, Icon } from "@dewee/ui";
import { useMemo, useState } from "react";
import { useNavigate } from "react-router";
import { RAIL } from "../routes";
import { useRuntime, useT } from "../runtime";
import { shellMessages } from "./messages";

interface Command {
  id: string;
  label: string;
  run(): void;
}

/** Global Cmd/Ctrl+K palette. Search updates as you type. */
export function CommandPalette({ open, onClose }: { open: boolean; onClose: () => void }) {
  const t = useT(shellMessages);
  const navigate = useNavigate();
  const { preferences } = useRuntime();
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);

  const commands = useMemo<Command[]>(() => {
    const nav = [...RAIL, { to: "/settings", icon: "settings", label: "settings" } as const].map((r) => ({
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
    ];
  }, [t, navigate, preferences]);

  const q = query.trim().toLowerCase();
  const results = q ? commands.filter((c) => c.label.toLowerCase().includes(q)) : commands;
  const pick = (c: Command | undefined) => {
    if (!c) return;
    c.run();
    setQuery("");
    onClose();
  };

  return (
    <Dialog open={open} onClose={onClose} title={t("paletteTitle")}>
      <div className="row" style={{ padding: "12px 16px", borderBottom: "1px solid var(--rule)" }}>
        <Icon name="search" size={16} strokeWidth={2} />
        <input
          className="grow"
          style={{ border: 0, outline: 0, background: "transparent", fontSize: 15 }}
          placeholder={t("palettePlaceholder")}
          aria-label={t("palettePlaceholder")}
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setActive(0);
          }}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown") setActive((a) => Math.min(a + 1, results.length - 1));
            else if (e.key === "ArrowUp") setActive((a) => Math.max(a - 1, 0));
            else if (e.key === "Enter") pick(results[active]);
          }}
        />
      </div>
      <ul aria-label={t("paletteTitle")} style={{ listStyle: "none", margin: 0, padding: 8 }}>
        {results.length === 0 && (
          <li className="small muted" style={{ padding: 10 }}>
            {t("paletteEmpty")}
          </li>
        )}
        {results.map((c, i) => (
          <li key={c.id}>
            <button
              type="button"
              aria-current={i === active ? "true" : undefined}
              className={i === active ? "list-i on" : "list-i"}
              style={{ width: "100%", border: 0, background: undefined }}
              onMouseEnter={() => setActive(i)}
              onClick={() => pick(c)}
            >
              {c.label}
            </button>
          </li>
        ))}
      </ul>
    </Dialog>
  );
}
