import { Button, Chip } from "@dewee/ui";
import { useId } from "react";
import type { ManagedServerPreset } from "../../features/start/managed-server";
import { OFF_STYLE } from "../../features/start/off-control";
import { DEWEE_CLOUD_ORIGIN, type ServerChoice } from "../../features/start/sign-in-flow";
import type { SignInApi } from "../../features/start/use-sign-in";
import { useRuntime, useT } from "../../runtime";
import { PresetNote } from "./managed-notice";
import { loginMessages } from "./messages";
import { useErrorText } from "./sign-in-text";

/** The Dewee Cloud this build signs in to, as the person reads it. */
const CLOUD_HOST = new URL(DEWEE_CLOUD_ORIGIN).host;

export function ServerPanel({
  kind,
  address,
  host,
  locked,
  signIn,
  onKind,
  onAddress,
  onUnavailable,
  noticeBodyId,
}: {
  kind: ServerChoice["kind"];
  address: string;
  host: string | null;
  /** The only server the organization allows on this device; the choice is then fixed. */
  locked: ManagedServerPreset | null;
  signIn: SignInApi;
  onKind: (kind: ServerChoice["kind"]) => void;
  onAddress: (address: string) => void;
  /** Called instead of checking or starting when this server has no client sign-in. */
  onUnavailable: () => void;
  /** Id of the unavailable explanation; the sign-in controls point at it while unavailable. */
  noticeBodyId: string;
}) {
  const t = useT(loginMessages);
  const { platform } = useRuntime();
  const errorText = useErrorText();
  const hintId = useId();
  const errorId = useId();
  const trustId = useId();
  const addressId = useId();
  const presetId = useId();
  const choice: ServerChoice = kind === "cloud" ? { kind } : { kind, address };
  const unavailable = signIn.status === "unavailable";
  const unavailableNote = unavailable ? noticeBodyId : undefined;
  const busy = signIn.status === "checking" || signIn.status === "starting" || signIn.status === "waiting-browser";
  const addressError = signIn.error === "invalid-address" || signIn.error === "not-https" ? errorText(signIn.error, host) : null;
  const server = signIn.server;
  return (
    <>
      <PresetNote describedId={presetId} />
      {!locked && (
        <fieldset className="st-two" style={{ border: 0, padding: 0, margin: 0 }}>
          <legend className="eyebrow" style={{ padding: "0 0 8px" }}>
            {t("whereLegend")}
          </legend>
          {(["cloud", "self-hosted"] as const).map((k) => (
            <label
              key={k}
              className={kind === k ? "card pad row st-choice on" : "card pad row st-choice"}
              style={{ alignItems: "flex-start" }}
            >
              <input type="radio" name="dewee-server" checked={kind === k} onChange={() => onKind(k)} disabled={busy} />
              <span>
                <b>{k === "cloud" ? t("cloud") : t("selfHosted")}</b>
                <span className="small muted" style={{ display: "block" }}>
                  {k === "cloud" ? t("cloudHint", { host: CLOUD_HOST }) : t("selfHostedHint")}
                </span>
              </span>
            </label>
          ))}
        </fieldset>
      )}

      <form
        className="card pad col"
        style={{ gap: 12 }}
        onSubmit={(e) => {
          e.preventDefault();
          if (unavailable) onUnavailable();
          else signIn.check(choice);
        }}
      >
        {kind === "self-hosted" && !locked && (
          <div className="field">
            <label htmlFor={addressId}>{t("address")}</label>
            <div className="row">
              <input
                id={addressId}
                className="input grow"
                value={address}
                placeholder={t("addressPlaceholder")}
                inputMode="url"
                autoComplete="url"
                spellCheck={false}
                aria-invalid={addressError ? true : undefined}
                aria-describedby={addressError ? `${errorId} ${hintId}` : hintId}
                onChange={(e) => onAddress(e.target.value)}
                disabled={busy}
              />
              <button type="submit" className="btn" disabled={busy} aria-describedby={unavailableNote}>
                {signIn.status === "checking" ? t("checking") : t("check")}
              </button>
            </div>
          </div>
        )}
        {kind === "self-hosted" && !locked && (
          <div id={hintId} className="small muted">
            {t("addressHint")}
          </div>
        )}
        {(kind === "cloud" || locked) && !server && (
          <div className="row wrap s13">
            <span className="grow sub">{locked ? locked.host : t("cloudHint", { host: CLOUD_HOST })}</span>
            <button
              type="submit"
              className="btn"
              disabled={busy}
              aria-describedby={[unavailableNote, locked ? presetId : undefined].filter(Boolean).join(" ") || undefined}
            >
              {signIn.status === "checking" ? t("checking") : t("check")}
            </button>
          </div>
        )}
        {addressError && (
          <div id={errorId} className="small" role="alert" style={{ color: "var(--danger)" }}>
            {addressError}
          </div>
        )}
        {server && (
          <div className="col s13" style={{ gap: 6, borderTop: "1px solid var(--rule)", paddingTop: 10 }} aria-live="polite">
            <div className="row">
              <Chip tone={server.compatible ? "ok" : "bad"}>{t("found")}</Chip>
              <span className="grow">
                {!server.compatible
                  ? t("foundIncompatible", { version: server.version, required: server.requiredVersion })
                  : server.version
                    ? t("foundBody", { version: server.version })
                    : t("foundSupported")}
              </span>
            </div>
            {server.signInMethod && (
              <div className="row">
                <Chip tone="neutral">{t("signInChip")}</Chip>
                <span className="grow">{server.signInMethod}</span>
              </div>
            )}
            {server.privateCa && (
              <div className="row" style={{ alignItems: "flex-start" }}>
                <Chip tone="warn">{t("certificate")}</Chip>
                <span className="grow">
                  {t("privateCa")} {server.fingerprint && <span className="mono small muted">{server.fingerprint}</span>}
                  <label className="row small sub" style={{ gap: 6, marginTop: 4 }}>
                    <input type="checkbox" checked={false} readOnly aria-disabled="true" aria-describedby={trustId} style={OFF_STYLE} />
                    {t("trustCert")}
                  </label>
                  <span id={trustId} className="small muted" style={{ display: "block" }}>
                    {t("trustCertNote")}
                  </span>
                </span>
              </div>
            )}
          </div>
        )}
      </form>

      <div className="col" style={{ gap: 8, maxWidth: 420 }}>
        <Button
          variant="primary"
          style={{ justifyContent: "center", padding: "13px 18px", fontSize: 15 }}
          disabled={busy || signIn.status === "done"}
          aria-describedby={unavailableNote}
          onClick={() => (unavailable ? onUnavailable() : signIn.start(choice))}
        >
          {kind === "cloud" ? t("continueCloud") : t("continue")}
        </Button>
        {host && !unavailable && (
          <div className="small muted">{t(platform === "desktop" ? "continueNoteDesktop" : "continueNoteWeb", { host })}</div>
        )}
      </div>
    </>
  );
}
