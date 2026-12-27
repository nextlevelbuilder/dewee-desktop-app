import type { Catalog, Vars } from "@dewee/core";
import { Button, Chip } from "@dewee/ui";
import { useEffect, useRef, useState } from "react";
import { useT } from "../../runtime";
import type { ComputerUseHost, ComputerUsePermission, ComputerUsePermissions, ComputerUseView } from "./host";
import { computerUseMessages } from "./messages";

type Key = typeof computerUseMessages extends Catalog<infer K> ? K : never;
type T = (key: Key, vars?: Vars) => string;

/** How often the steps are read again while one is still off. */
export const PERMISSION_POLL_MS = 2000;

const ORDER: readonly { permission: ComputerUsePermission; field: keyof ComputerUsePermissions }[] = [
  { permission: "accessibility", field: "accessibility" },
  { permission: "screen-recording", field: "screenRecording" },
];

const allGranted = (p: ComputerUsePermissions) => p.accessibility === "granted" && p.screenRecording === "granted";

/**
 * One step per macOS permission Computer Use needs, shown while the person has it on. The host
 * reads them from the broker binary and shows macOS's own prompt; this only shows where they
 * stand and passes on the person's press. Read again every few seconds while one is off, and
 * whenever Dewee comes back to the front (the person may have changed System Settings).
 */
export function PermissionSteps({ host, view }: { host: ComputerUseHost; view: ComputerUseView }) {
  const t = useT(computerUseMessages);
  const [perms, setPerms] = useState<ComputerUsePermissions | null>(null);
  const [problem, setProblem] = useState<"failed" | "unsent" | null>(null);
  const read = host.permissions;
  const active = Boolean(read) && view.platform === "macos" && view.optIn;
  const done = perms !== null && allGranted(perms);

  const refresh = useRef<() => void>(() => {});
  useEffect(() => {
    if (!active || !read) {
      setPerms(null);
      return;
    }
    let live = true;
    refresh.current = () => {
      read.call(host).then(
        (next) => {
          if (live) setPerms(next);
        },
        () => {
          if (live) setPerms(null);
        },
      );
    };
    refresh.current();
    const onFocus = () => refresh.current();
    const onVisible = () => {
      if (document.visibilityState === "visible") refresh.current();
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      live = false;
      refresh.current = () => {};
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [active, read, host]);

  // Polls only while a step is still off; focus still rechecks once all are on.
  useEffect(() => {
    if (!active || perms === null || done) return;
    const id = window.setInterval(() => refresh.current(), PERMISSION_POLL_MS);
    return () => window.clearInterval(id);
  }, [active, perms, done]);

  // Once both are on, a broker that could not reach the desktop is started again.
  const retried = useRef(false);
  useEffect(() => {
    if (!done) {
      retried.current = false;
      return;
    }
    if (!retried.current && view.status === "unavailable" && view.unavailable === "provider-unavailable") {
      retried.current = true;
      host.retry();
    }
  }, [done, view.status, view.unavailable, host]);

  if (!active || perms === null) return null;

  const press = (permission: ComputerUsePermission) => {
    setProblem(null);
    const request = host.requestPermission?.bind(host);
    if (!request) return;
    request(permission).then(
      () => refresh.current(),
      () => setProblem("failed"),
    );
  };

  const restart = () => {
    setProblem(null);
    host.restartApp?.().then(
      (outcome) => {
        if (outcome === "unsent-work") setProblem("unsent");
      },
      () => setProblem("failed"),
    );
  };

  if (done) {
    return (
      <div className="s13" role="status">
        <Chip tone="ok">{t("perm.granted")}</Chip> {t("perm.allDone")}
      </div>
    );
  }

  // The first permission still off carries the one primary action.
  const first = ORDER.find(({ field }) => perms[field] !== "granted")?.permission;
  return (
    <fieldset className="col" style={{ gap: 10, border: 0, padding: 0, margin: 0, minWidth: 0 }} aria-labelledby="cu-perms-title">
      <span className="col" style={{ gap: 2 }}>
        <b id="cu-perms-title" className="s13">
          {t("permsTitle")}
        </b>
        <span className="small muted">{t("permsIntro")}</span>
      </span>
      {ORDER.map(({ permission, field }) => (
        <Row
          key={permission}
          t={t}
          permission={permission}
          step={perms[field]}
          primary={permission === first}
          onPress={() => press(permission)}
          onRestart={restart}
        />
      ))}
      {problem && (
        <div className="small" role="alert">
          {t(problem === "unsent" ? "perm.restartUnsent" : "perm.failed")}
        </div>
      )}
    </fieldset>
  );
}

function Row({
  t,
  permission,
  step,
  primary,
  onPress,
  onRestart,
}: {
  t: T;
  permission: ComputerUsePermission;
  step: ComputerUsePermissions["accessibility"];
  primary: boolean;
  onPress: () => void;
  onRestart: () => void;
}) {
  const granted = step === "granted";
  return (
    <div className="row wrap s13" style={{ gap: 8, alignItems: "flex-start" }}>
      <span className="col grow" style={{ gap: 2, minWidth: 180 }}>
        <span className="row" style={{ gap: 6 }}>
          <span>{t(`perm.${permission}`)}</span>
          <Chip tone={granted ? "ok" : "warn"}>{t(granted ? "perm.granted" : "perm.missing")}</Chip>
        </span>
        <span className="small muted">{step === "asked" ? t(`perm.asked.${permission}`) : t(`perm.${permission}.why`)}</span>
      </span>
      {!granted && (
        <span className="row" style={{ gap: 6 }}>
          <Button
            small
            variant={primary ? "primary" : "secondary"}
            onClick={onPress}
            aria-label={`${t(step === "asked" ? "perm.openSettings" : "perm.allow")}: ${t(`perm.${permission}`)}`}
          >
            {t(step === "asked" ? "perm.openSettings" : "perm.allow")}
          </Button>
          {step === "asked" && permission === "screen-recording" && (
            <Button small onClick={onRestart}>
              {t("perm.restart")}
            </Button>
          )}
        </span>
      )}
    </div>
  );
}
