import { Button, Chip, Icon } from "@dewee/ui";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useId, useRef } from "react";
import { DESKTOP_RELEASES_URL } from "../../features/start/build-info";
import type { ManagedServerPreset } from "../../features/start/managed-server";
import { OFF_STYLE } from "../../features/start/off-control";
import { ReviewCertificate } from "../../features/start/review-certificate";
import { SERVER_TRUST_QUERY } from "../../features/start/server-trust";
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
  const { platform, openExternal, serverTrust } = useRuntime();
  // Offered only where the person may limit a server to its certificate authority.
  const trust = useQuery({
    queryKey: SERVER_TRUST_QUERY,
    queryFn: () => serverTrust?.list() ?? null,
    enabled: !!serverTrust,
    retry: false,
  }).data;
  const errorText = useErrorText();
  const hintId = useId();
  const errorId = useId();
  const trustId = useId();
  const addressId = useId();
  const presetId = useId();
  const regionId = useId();
  const addressRef = useRef<HTMLInputElement>(null);
  const cloudRef = useRef<HTMLDivElement>(null);
  const choice: ServerChoice = kind === "cloud" ? { kind } : { kind, address };
  const unavailable = signIn.status === "unavailable";
  const unavailableNote = unavailable ? noticeBodyId : undefined;
  const busy = signIn.status === "checking" || signIn.status === "starting" || signIn.status === "waiting-browser";
  const addressError = signIn.error === "invalid-address" || signIn.error === "not-https" ? errorText(signIn.error, host) : null;
  const server = signIn.server;
  // The self-hosted address is behind a disclosure: open exactly while that server is the choice,
  // so an organization's (or the demo's) self-hosted server lands open on its address.
  const selfHosted = kind === "self-hosted" && !locked;
  // A host that signs in only to its own server (the web app) offers no other server; it says
  // where a self-hosted server is signed in to instead of offering a choice that cannot work.
  // An organization preset can still make a self-hosted server the choice on such a host; the
  // region then stays, so that choice keeps its address and its sign-in action instead of none.
  const otherServers = !signIn.ownServerOnly || selfHosted;
  // The Dewee Cloud action signs in to the host's own server when the host names it (the web
  // app's BFF issuer), else to this build's Dewee Cloud. A self-hosted own server is named as
  // itself: the person is already at that server's web app, so nothing sends them elsewhere.
  const ownSelfHosted = signIn.ownServer?.kind === "self-hosted";
  const cloudHost = signIn.ownServer?.host ?? CLOUD_HOST;
  // Where focus goes after the person opens the self-hosted server or goes back to Dewee Cloud.
  const movedByPerson = useRef<"address" | "cloud" | null>(null);
  useEffect(() => {
    if (selfHosted && movedByPerson.current === "address") addressRef.current?.focus();
    if (!selfHosted && movedByPerson.current === "cloud") cloudRef.current?.querySelector("button")?.focus();
    movedByPerson.current = null;
  }, [selfHosted]);

  const continueNote = (noteHost: string) => (
    <div className="small muted">{t(platform === "desktop" ? "continueNoteDesktop" : "continueNoteWeb", { host: noteHost })}</div>
  );

  // Sign in to the current choice: the organization's locked server, or the self-hosted address.
  const primary = (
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
      {host && !unavailable && continueNote(host)}
    </div>
  );

  // Dewee Cloud comes first and renders the same, open or closed, so the self-hosted toggle below
  // it stays where the person pressed it. While the self-hosted server is the choice, Dewee Cloud
  // is no longer the primary action; the transparent border keeps its height equal to the
  // bordered secondary button.
  const cloud = (
    <div ref={cloudRef} className="col" style={{ gap: 8, maxWidth: 420 }}>
      <Button
        variant={selfHosted ? "secondary" : "primary"}
        style={{
          justifyContent: "center",
          padding: "13px 18px",
          fontSize: 15,
          ...(selfHosted ? {} : { border: "1px solid transparent" }),
        }}
        disabled={busy || signIn.status === "done"}
        aria-describedby={unavailableNote}
        onClick={() => {
          if (unavailable) return onUnavailable();
          if (selfHosted) onKind("cloud");
          signIn.start({ kind: "cloud" });
        }}
      >
        {ownSelfHosted ? t("continueOwnServer", { host: cloudHost }) : t("continueCloud")}
      </Button>
      <div className="small sub">{t(ownSelfHosted ? "ownServerHint" : "cloudHint", { host: cloudHost })}</div>
      {!unavailable && continueNote(cloudHost)}
    </div>
  );

  const form = (
    <form
      className="card pad col"
      style={{ gap: 12 }}
      onSubmit={(e) => {
        e.preventDefault();
        if (unavailable) onUnavailable();
        else signIn.check(choice);
      }}
    >
      {selfHosted && (
        <div className="field">
          <label htmlFor={addressId}>{t("address")}</label>
          <div className="row">
            <input
              ref={addressRef}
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
      {selfHosted && (
        <div id={hintId} className="small muted">
          {t("addressHint")}
        </div>
      )}
      {locked && !server && (
        <div className="row wrap s13">
          <span className="grow sub">{locked.host}</span>
          <button type="submit" className="btn" disabled={busy} aria-describedby={[unavailableNote, presetId].filter(Boolean).join(" ")}>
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
          {trust?.available && server.kind === "self-hosted" && <ReviewCertificate origin={server.origin} />}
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
  );

  return (
    <>
      <PresetNote describedId={presetId} />
      {locked ? (
        <>
          {form}
          {primary}
        </>
      ) : (
        <>
          {cloud}
          {otherServers && (
            <div className="row wrap" style={{ gap: 8 }}>
              <Button
                type="button"
                variant="ghost"
                small
                aria-expanded={selfHosted}
                aria-controls={regionId}
                disabled={busy}
                onClick={() => {
                  movedByPerson.current = selfHosted ? null : "address";
                  onKind(selfHosted ? "cloud" : "self-hosted");
                }}
              >
                <Icon
                  name="chevron"
                  size={14}
                  style={{ transform: selfHosted ? "rotate(90deg)" : undefined, transition: "transform 120ms ease" }}
                />
                {t("selfHostedToggle")}
              </Button>
            </div>
          )}
          {/* What a Dewee Cloud attempt found sits below the toggle: opening the self-hosted server
              clears it, and nothing above the toggle may change when the person presses it. */}
          {!selfHosted && server && form}
          {otherServers ? (
            <div id={regionId} className="col" style={{ gap: 14 }} hidden={!selfHosted}>
              {selfHosted && (
                <>
                  {form}
                  {primary}
                  <div>
                    <Button
                      type="button"
                      variant="ghost"
                      small
                      disabled={busy}
                      onClick={() => {
                        movedByPerson.current = "cloud";
                        onKind("cloud");
                      }}
                    >
                      {t("useCloudInstead")}
                    </Button>
                  </div>
                </>
              )}
            </div>
          ) : (
            !ownSelfHosted && (
              <>
                <p className="small muted" style={{ margin: 0, maxWidth: "46ch" }}>
                  {t("selfHostedOwnOnly")}{" "}
                  <a
                    href={DESKTOP_RELEASES_URL}
                    onClick={(e) => {
                      e.preventDefault();
                      openExternal(DESKTOP_RELEASES_URL);
                    }}
                  >
                    {t("selfHostedOwnOnlyDesktop")}
                  </a>
                  .
                </p>
                <p className="small muted" style={{ margin: 0, maxWidth: "46ch" }}>
                  {t("selfHostedCertificate")}
                </p>
              </>
            )
          )}
        </>
      )}
    </>
  );
}
