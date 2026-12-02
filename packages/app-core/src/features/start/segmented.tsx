import { useId } from "react";
import "./start.css";

export interface SegmentedOption<T extends string> {
  value: T;
  label: string;
}

/**
 * Segmented control built on native radio inputs, so the browser provides one tab
 * stop and arrow-key selection; the focus ring is drawn on the visible segment.
 */
export function Segmented<T extends string>({
  label,
  value,
  options,
  onChange,
  describedBy,
}: {
  label: string;
  value: T;
  options: readonly SegmentedOption<T>[];
  onChange: (value: T) => void;
  /** Id of helper text announced with the group. */
  describedBy?: string;
}) {
  const name = useId();
  return (
    <fieldset className="st-seg" aria-describedby={describedBy}>
      <legend className="sr">{label}</legend>
      {options.map((o) => {
        const on = o.value === value;
        return (
          <label key={o.value} className={on ? "btn btn-sm st-seg-on" : "btn-g btn-sm"}>
            <input type="radio" className="sr" name={name} value={o.value} checked={on} onChange={() => onChange(o.value)} />
            {o.label}
          </label>
        );
      })}
    </fieldset>
  );
}
