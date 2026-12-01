import { Button, Skeleton } from "@dewee/ui";
import { type ReactNode, useId } from "react";
import { Link } from "react-router";
import { startMessages } from "../../features/start/messages";
import { useT } from "../../runtime";

export type CardLoad = { status: "pending" } | { status: "error"; retry: () => void } | { status: "success" };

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
          <Link to={link.to} className="small">
            {link.label}
          </Link>
        )}
      </div>
      {load.status === "pending" ? (
        <Skeleton lines={3} />
      ) : load.status === "error" ? (
        <div className="row wrap s13" role="alert">
          <span className="chip chip-bad">{t("cardFailed")}</span>
          <Button small onClick={load.retry}>
            {t("retry")}
          </Button>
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
