import { DemoBadge } from "@dewee/ui";
import type { ReactNode } from "react";
import { useRuntime, useT } from "../../runtime";
import { startMessages } from "./messages";
import "./start.css";

/** Marker for fixture or sample content, shown next to a page or card title. */
export function SampleBadge({ show }: { show?: boolean }) {
  const t = useT(startMessages);
  const { demo } = useRuntime();
  if (!(show ?? demo)) return null;
  return <DemoBadge label={t("demo")} title={t("demoTitle")} />;
}

/**
 * Page heading used across the start and system screens: eyebrow, serif title with
 * one emphasised phrase, optional aside, and the thin tile band underneath.
 */
export function PageHeader({
  eyebrow,
  title,
  emphasis,
  aside,
  lead,
  badge,
}: {
  eyebrow: string;
  title: string;
  emphasis?: string;
  aside?: ReactNode;
  lead?: ReactNode;
  badge?: ReactNode;
}) {
  return (
    <>
      <div className="row wrap" style={{ alignItems: "flex-end", gap: 16, position: "relative" }}>
        {lead}
        <div className="grow">
          <div className="row wrap" style={{ gap: 8 }}>
            <div className="eyebrow">— {eyebrow}</div>
            {badge}
          </div>
          <h1 className="h1" style={{ marginTop: 6 }}>
            {title}
            {emphasis && (
              <>
                {" "}
                <span className="em">{emphasis}</span>
              </>
            )}
          </h1>
        </div>
        {aside}
      </div>
      <div className="tile-band thin" aria-hidden="true" />
    </>
  );
}
