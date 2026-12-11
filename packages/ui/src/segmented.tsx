import { type KeyboardEvent, type ReactNode, useId } from "react";
import { rovingTarget } from "./tabs";

export interface SegmentedOption<T extends string> {
  value: T;
  label: ReactNode;
}

interface Common<T extends string> {
  /** Accessible name of the group. */
  label: string;
  value: T;
  options: readonly SegmentedOption<T>[];
  /** Not an inference site, so a `useState` setter of the value union fits. */
  onChange(value: NoInfer<T>): void;
  /** Id of helper text announced with the group. */
  describedBy?: string;
}

/**
 * The semantics a segmented control carries:
 * - `radio`: one choice, as native radio inputs in a fieldset. One tab stop, and the browser
 *   moves the choice with the arrow keys.
 * - `tabs`: a WAI-ARIA tab list that switches what is shown. Only the selected tab is in the
 *   Tab order; Left/Right wrap (following the reading direction), Home/End jump, and moving
 *   selects. Keys pressed with a modifier are left to the browser. `tabId` and `controls`
 *   tie the tabs to their panel.
 * - `toggles`: buttons that are pressed or not, each its own tab stop.
 */
export type SegmentedProps<T extends string> = Common<T> &
  ({ kind: "radio" } | { kind: "tabs"; tabId?: (value: T) => string; controls?: string } | { kind: "toggles" });

const segmentClass = (on: boolean) => (on ? "btn btn-sm seg-on" : "btn-g btn-sm");

/**
 * The one segmented control: a track of options with the selected one marked by weight and a
 * 3:1 ring (`.seg-on`), never by colour alone.
 */
export function Segmented<T extends string>(props: SegmentedProps<T>) {
  const { label, value, options, onChange, describedBy } = props;
  const name = useId();
  if (props.kind === "radio") {
    return (
      <fieldset className="seg" aria-describedby={describedBy}>
        <legend className="sr">{label}</legend>
        {options.map((o) => {
          const on = o.value === value;
          return (
            <label key={o.value} className={segmentClass(on)}>
              <input type="radio" className="sr" name={name} value={o.value} checked={on} onChange={() => onChange(o.value)} />
              {o.label}
            </label>
          );
        })}
      </fieldset>
    );
  }
  if (props.kind === "tabs") {
    const { tabId, controls } = props;
    const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
      const target = rovingTarget(
        e,
        options.findIndex((o) => o.value === value),
        options.length,
      );
      if (target === undefined) return;
      const index = (target + options.length) % options.length;
      const next = options[index];
      if (!next) return;
      e.preventDefault();
      onChange(next.value);
      e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]')[index]?.focus();
    };
    return (
      <div role="tablist" aria-label={label} aria-describedby={describedBy} className="seg" onKeyDown={onKey}>
        {options.map((o) => {
          const on = o.value === value;
          return (
            <button
              key={o.value}
              type="button"
              role="tab"
              id={tabId?.(o.value)}
              aria-selected={on}
              aria-controls={controls}
              tabIndex={on ? 0 : -1}
              className={segmentClass(on)}
              onClick={() => onChange(o.value)}
            >
              {o.label}
            </button>
          );
        })}
      </div>
    );
  }
  return (
    <fieldset className="seg" aria-describedby={describedBy}>
      <legend className="sr">{label}</legend>
      {options.map((o) => {
        const on = o.value === value;
        return (
          <button key={o.value} type="button" aria-pressed={on} className={segmentClass(on)} onClick={() => onChange(o.value)}>
            {o.label}
          </button>
        );
      })}
    </fieldset>
  );
}
