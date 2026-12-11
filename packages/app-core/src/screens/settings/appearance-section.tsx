import type { Density, Locale, ThemePref } from "@dewee/core";
import { Segmented } from "@dewee/ui";
import { type ReactNode, useId, useSyncExternalStore } from "react";
import { OFF_STYLE } from "../../features/start/off-control";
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
  off,
  onChange,
}: {
  label: string;
  hint?: ReactNode;
  checked: boolean;
  /** Shown but not changeable here; stays focusable and announces `hint` as the reason. */
  off?: boolean;
  onChange?: (checked: boolean) => void;
}) {
  const hintId = useId();
  return (
    <label className="row s13" style={{ alignItems: "flex-start", cursor: off ? "not-allowed" : "pointer" }}>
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
        aria-disabled={off ? true : undefined}
        style={off ? OFF_STYLE : undefined}
        aria-describedby={hint ? hintId : undefined}
        onChange={(e) => !off && onChange?.(e.target.checked)}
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
  const density = preferences((s) => s.density);
  const setDensity = preferences((s) => s.setDensity);
  const reducedMotion = usePrefersReducedMotion();
  const densityHint = useId();
  const themes: { value: ThemePref; label: string }[] = [
    { value: "system", label: t("themeSystem") },
    { value: "light", label: t("themeLight") },
    { value: "dark", label: t("themeDark") },
  ];
  const densities: { value: Density; label: string }[] = [
    { value: "comfortable", label: t("densityComfortable") },
    { value: "compact", label: t("densityCompact") },
  ];
  return (
    <section className="card pad col" style={{ gap: 14 }} aria-labelledby="settings-appearance">
      <b id="settings-appearance">{t("appearance")}</b>
      <div className="row wrap">
        <span className="grow s13">{t("theme")}</span>
        <Segmented kind="radio" label={t("theme")} value={theme} options={themes} onChange={setTheme} />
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
      <div className="row wrap" style={{ alignItems: "flex-start" }}>
        <span className="grow s13">
          {t("density")}
          <span id={densityHint} className="small muted" style={{ display: "block" }}>
            {t("densityHint")}
          </span>
        </span>
        <Segmented kind="radio" label={t("density")} value={density} options={densities} onChange={setDensity} describedBy={densityHint} />
      </div>
      <ToggleRow label={t("drum")} hint={t("drumHint")} checked off />
      <ToggleRow label={t("reduceMotion")} hint={t("reduceMotionHint")} checked={reducedMotion} off />
    </section>
  );
}
