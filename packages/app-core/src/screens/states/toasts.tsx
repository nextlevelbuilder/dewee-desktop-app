import { Button, Chip } from "@dewee/ui";
import { useState } from "react";
import { Link } from "react-router";
import { useSecondsLeft } from "../../features/start/countdown";
import { useT } from "../../runtime";
import { statesReferenceMessages } from "./reference-messages";

const UNDO_MS = 5000;

/**
 * Toast examples. They sit in a polite live region and never take focus; the
 * undo window counts down and disappears when it closes.
 */
export function ToastStack() {
  const t = useT(statesReferenceMessages);
  const [deadline, setDeadline] = useState(() => Date.now() + UNDO_MS);
  const [undone, setUndone] = useState(false);
  const seconds = useSecondsLeft(deadline) ?? 0;
  return (
    <div className="col">
      <div className="col" role="status" aria-live="polite">
        <div className="card lift row pad st-toast">
          <Chip tone={undone ? "neutral" : "ok"}>{t("toastSent")}</Chip>
          <span className="s13 grow">{undone ? t("undone") : t("toastSentText")}</span>
          {!undone && seconds > 0 && (
            <Button variant="ghost" small style={{ color: "var(--accent-ink)" }} onClick={() => setUndone(true)}>
              {t("undoIn", { n: seconds })}
            </Button>
          )}
        </div>
        <div className="card lift row pad st-toast">
          <Chip>{t("toastDone")}</Chip>
          <span className="s13 grow">{t("toastDoneText")}</span>
          <Link className="btn-g btn-sm" to="/inbox" style={{ color: "var(--accent-ink)" }}>
            {t("open")}
          </Link>
        </div>
      </div>
      <div className="small muted">{t("toastRule")}</div>
      <Button
        small
        style={{ alignSelf: "flex-start" }}
        onClick={() => {
          setUndone(false);
          setDeadline(Date.now() + UNDO_MS);
        }}
      >
        {t("replay")}
      </Button>
    </div>
  );
}
