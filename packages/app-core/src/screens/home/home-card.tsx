import { Skeleton } from "@dewee/ui";
import { type ReactNode, useId } from "react";
import { Link } from "react-router";
import { startMessages } from "../../features/start/messages";
import { useT } from "../../runtime";
import { ReadRetry } from "../../shared/retry-action";

/**
 * A card's load state. A failure carries its error, so Try again appears only when it can
 * help (the shared read rule), and `busy` while a retry runs, so the notice and its button
 * stay in place instead of a skeleton replacing them.
 */
export type CardLoad =
  | { status: "pending" }
  | { status: "error"; error: unknown; busy: boolean; retry: () => void }
  | { status: "success" };

/**
 * One Home card: title row with an optional link and marker, then a loading
 * skeleton, an error with retry, or the content. Each card can fail on its own.
 */
export function HomeCard({
  title,
  link,
  aside,
  load,
  className,
  children,
}: {
  title: string;
  link?: { to: string; label: string };
  aside?: ReactNode;
  load: CardLoad;
  className?: string;
  children: ReactNode;
}) {
  const t = useT(startMessages);
  const titleId = useId();
  return (
    <section className={["card pad col", className ?? ""].join(" ")} aria-labelledby={titleId} aria-busy={load.status === "pending"}>
      <div className="row wrap">
        <b id={titleId} className="grow">
          {title}
        </b>
        {aside}
        {link && (
          <Link to={link.to} className="small home-head-link">
            {link.label}
          </Link>
        )}
      </div>
      {load.status === "pending" ? (
        <Skeleton lines={3} />
      ) : load.status === "error" ? (
        <div className="row wrap s13" role="alert">
          <span className="chip chip-bad">{t("cardFailed")}</span>
          <ReadRetry error={load.error} onRetry={load.retry} busy={load.busy} className="btn btn-sm" />
        </div>
      ) : (
        children
      )}
    </section>
  );
}

/** Empty card body: one sentence and at most one next action. */
export function CardEmpty({ text, action }: { text: string; action?: { to: string; label: string } }) {
  return (
    <div className="col s13" style={{ gap: 8 }}>
      <span className="sub">{text}</span>
      {action && (
        <Link className="btn btn-sm" to={action.to} style={{ alignSelf: "flex-start" }}>
          {action.label}
        </Link>
      )}
    </div>
  );
}
