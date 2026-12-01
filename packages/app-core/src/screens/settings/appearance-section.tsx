import type { Locale, ThemePref } from "@dewee/core";
import { type ReactNode, useId, useSyncExternalStore } from "react";
import { Segmented } from "../../features/start/segmented";
import { useRuntime, useT } from "../../runtime";
import { settingsMessages } from "./messages";

/** Language names are always shown in their own language. */
const LANGUAGES: { value: Locale; label: string }[] = [
  { value: "vi", label: "Tiếng Việt" },
  { value: "en", label: "English" },
];

const REDUCED_MOTION = "(prefers-reduced-motion: reduce)";

function usePrefersReducedMotion(): boolean {
  return useSyncExternalStore(
    (cb) => {
      const mq = typeof window.matchMedia === "function" ? window.matchMedia(REDUCED_MOTION) : null;
      mq?.addEventListener("change", cb);
      return () => mq?.removeEventListener("change", cb);
    },
    () => (typeof window.matchMedia === "function" ? window.matchMedia(REDUCED_MOTION).matches : false),
  );
}

/** A labelled checkbox row with helper text. */
export function ToggleRow({
  label,
  hint,
  checked,
  disabled,
  onChange,
}: {
  label: string;
  hint?: ReactNode;
  checked: boolean;
  disabled?: boolean;
  onChange?: (checked: boolean) => void;
}) {
  const hintId = useId();
  return (
    <label className="row s13" style={{ alignItems: "flex-start", cursor: disabled ? "default" : "pointer" }}>
      <span className="grow">
        {label}
        {hint && (
          <span id={hintId} className="small muted" style={{ display: "block" }}>
            {hint}
          </span>
        )}
      </span>
      <input
        type="checkbox"
        checked={checked}
        disabled={disabled}
        aria-describedby={hint ? hintId : undefined}
        onChange={(e) => onChange?.(e.target.checked)}
      />
    </label>
  );
}

export function AppearanceSection() {
  const t = useT(settingsMessages);
  const { preferences } = useRuntime();
  const theme = preferences((s) => s.theme);
  const locale = preferences((s) => s.locale);
  const setTheme = preferences((s) => s.setTheme);
  const setLocale = preferences((s) => s.setLocale);
  const reducedMotion = usePrefersReducedMotion();
  const densityHint = useId();
  const themes: { value: ThemePref; label: string }[] = [
    { value: "system", label: t("themeSystem") },
    { value: "light", label: t("themeLight") },
    { value: "dark", label: t("themeDark") },
  ];
  return (
    <section className="card pad col" style={{ gap: 14 }} aria-labelledby="settings-appearance">
      <b id="settings-appearance">{t("appearance")}</b>
      <div className="row wrap">
        <span className="grow s13">{t("theme")}</span>
        <Segmented label={t("theme")} value={theme} options={themes} onChange={setTheme} />
      </div>
      <label className="row wrap">
        <span className="grow s13">{t("language")}</span>
        <select
          className="input"
          aria-label={t("language")}
          style={{ width: "auto" }}
          value={locale}
          onChange={(e) => {
            const next = LANGUAGES.find((l) => l.value === e.target.value);
            if (next) setLocale(next.value);
          }}
        >
          {LANGUAGES.map((l) => (
            <option key={l.value} value={l.value} lang={l.value}>
              {l.label}
            </option>
          ))}
        </select>
      </label>
      <label className="row wrap" style={{ alignItems: "flex-start" }}>
        <span className="grow s13">
          {t("density")}
          <span id={densityHint} className="small muted" style={{ display: "block" }}>
            {t("densityHint")}
          </span>
        </span>
        <select
          className="input"
          aria-label={t("density")}
          style={{ width: "auto" }}
          disabled
          aria-describedby={densityHint}
          defaultValue="comfortable"
        >
          <option value="comfortable">{t("densityComfortable")}</option>
        </select>
      </label>
      <ToggleRow label={t("drum")} hint={t("drumHint")} checked disabled />
      <ToggleRow label={t("reduceMotion")} hint={t("reduceMotionHint")} checked={reducedMotion} disabled />
    </section>
  );
}
