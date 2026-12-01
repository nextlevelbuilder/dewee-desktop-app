import { Chip } from "@dewee/ui";
import type { ReactNode } from "react";
import { useT } from "../../runtime";
import { laneMessages } from "./messages";
import "./lane.css";

/**
 * The Workbench is always drawn in the dark Lamplight theme. The attribute
 * re-themes only this subtree; the rest of the shell keeps the user's theme.
 */
export function DarkSurface({ children }: { children: ReactNode }) {
  return (
    <div className="ak-screen ak-dark" data-theme="dark">
      {children}
    </div>
  );
}

/**
 * Visible notice that DevBox execution is off. Disabled controls point at it
 * with `aria-describedby={id}` so the reason is announced with each control.
 */
export function WorkbenchOffNotice({ id }: { id: string }) {
  const t = useT(laneMessages);
  return (
    <div
      className="row wrap"
      role="status"
      style={{ padding: "8px 14px", borderBottom: "1px solid var(--rule)", position: "relative", gap: 8 }}
    >
      <Chip tone="warn">{t("offTitle")}</Chip>
      <span id={id} className="small sub grow">
        {t("workbenchOffBody")}
      </span>
    </div>
  );
}
