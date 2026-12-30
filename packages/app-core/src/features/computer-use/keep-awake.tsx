import { formatDateTime } from "@dewee/core";
import { Button } from "@dewee/ui";
import { useId, useState } from "react";
import { useLocale, useT } from "../../runtime";
import { type ComputerUseHost, type ComputerUseView, KEEP_AWAKE_MINUTES, KEEP_AWAKE_PRESET, type KeepAwakeMinutes } from "./host";
import { computerUseMessages } from "./messages";

/**
 * Keeping the computer awake while an agent works: the person's choice for one session of
 * access, off until they make it. The host holds the computer awake and ends the choice; this
 * only asks and says where it stands, with what it costs (the computer stays unlocked). On
 * Windows the hold cannot stop a screen saver or an organisation's lock, so the words there
 * do not promise an unlocked computer.
 */

interface Props {
  host: ComputerUseHost;
  view: ComputerUseView;
}

/** Whether there is anything to choose: the host can, and Computer Use runs and is not stopped. */
function offered({ host, view }: Props): boolean {
  return host.keepAwake !== undefined && view.status === "running" && view.optIn && !view.stopped;
}

const WORDS = {
  windows: { hint: "keepAwakeHint.windows", holding: "keepAwakeHolding.windows" },
  other: { hint: "keepAwakeHint", holding: "keepAwakeHolding" },
} as const;

function words(view: ComputerUseView) {
  return WORDS[view.platform === "windows" ? "windows" : "other"];
}

function useKeepAwakeLines(view: ComputerUseView) {
  const t = useT(computerUseMessages);
  const locale = useLocale();
  const chosen = view.keepAwake;
  return {
    t,
    line: chosen
      ? t(chosen.holding ? words(view).holding : "keepAwakeWaiting", { time: formatDateTime(new Date(chosen.untilMs), locale) })
      : null,
    ended: !chosen && view.keepAwakeEnded ? t(`keepAwakeEnded.${view.keepAwakeEnded}`) : null,
  };
}

/** In Settings: choose how long, or turn it off. */
export function KeepAwakeSetting({ host, view }: Props) {
  const { t, line, ended } = useKeepAwakeLines(view);
  const [minutes, setMinutes] = useState<KeepAwakeMinutes>(KEEP_AWAKE_PRESET);
  const id = useId();
  if (!offered({ host, view })) return null;
  return (
    <div className="col" style={{ gap: 6 }}>
      <span id={`${id}-label`} className="s13">
        {t("keepAwake")}
      </span>
      <span id={`${id}-hint`} className="small muted">
        {t(words(view).hint)}
      </span>
      <div className="row wrap s13" style={{ gap: 8 }}>
        {view.keepAwake ? (
          <>
            <span className="grow" role="status">
              {line}
            </span>
            <Button small onClick={() => host.keepAwake?.(null)}>
              {t("keepAwakeStop")}
            </Button>
          </>
        ) : (
          <>
            <select
              className="input"
              style={{ width: "auto" }}
              aria-label={t("keepAwakeFor")}
              value={minutes}
              onChange={(e) => setMinutes(Number(e.target.value) as KeepAwakeMinutes)}
            >
              {KEEP_AWAKE_MINUTES.map((m) => (
                <option key={m} value={m}>
                  {t(`keepAwake.${m}`)}
                </option>
              ))}
            </select>
            <Button small aria-describedby={`${id}-label ${id}-hint`} onClick={() => host.keepAwake?.(minutes)}>
              {t("keepAwakeStart")}
            </Button>
          </>
        )}
      </div>
      {ended && (
        <span className="s13" role="status">
          {ended}
        </span>
      )}
    </div>
  );
}

/** In the stop bar's status region: where the choice stands, or why it ended. */
export function KeepAwakeBarLine({ host, view }: Props) {
  const { line, ended } = useKeepAwakeLines(view);
  if (!offered({ host, view }) || !(line ?? ended)) return null;
  return <span className="s13">{line ?? ended}</span>;
}

/** In the stop bar, while an agent holds access or the choice stands: one button, with the preset time. */
export function KeepAwakeBarButton({ host, view }: Props) {
  const t = useT(computerUseMessages);
  if (!offered({ host, view }) || !(view.activeGrant || view.keepAwake)) return null;
  return (
    <span className="row wrap s13" style={{ gap: 8, flex: "1 1 100%", justifyContent: "flex-end" }}>
      {view.keepAwake ? (
        <Button small onClick={() => host.keepAwake?.(null)}>
          {t("keepAwakeStop")}
        </Button>
      ) : (
        <Button small title={t(words(view).hint)} onClick={() => host.keepAwake?.(KEEP_AWAKE_PRESET)}>
          {t("keepAwakeStart")} · {t(`keepAwake.${KEEP_AWAKE_PRESET}`)}
        </Button>
      )}
    </span>
  );
}
