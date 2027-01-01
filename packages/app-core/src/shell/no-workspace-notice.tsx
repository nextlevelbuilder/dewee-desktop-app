import { consoleNewWorkspaceUrl, consoleWorkspaceUrl, type WaitingWorkspace, type WorkspaceListing } from "@dewee/core";
import { Button, Chip, StateNotice } from "@dewee/ui";
import { type ReactNode, useId, useRef } from "react";
import { useNamedConsoleOrigin } from "../features/start/sign-in-adapter";
import { useCertificateWarning } from "../features/start/use-certificate-warning";
import { useWorkspaceWatch } from "../features/start/workspace-watch";
import { useRuntime, useT } from "../runtime";
import { isolatedName } from "./isolated-name";
import { useHeadingFocusAfter } from "./main-heading-focus";
import { shellMessages } from "./messages";
import { type SessionWorkspace, switchWorkspace, useClearWorkspaceData, useSession } from "./session";

type ShellKey = keyof (typeof shellMessages)["en"];

/** A console page, opened outside the app however the link is pressed. */
function ConsoleLink({ href, label, primary, children }: { href: string; label?: string; primary?: boolean; children: ReactNode }) {
  const { openExternal } = useRuntime();
  return (
    <a
      className={primary ? "btn-p" : "btn btn-sm"}
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      aria-label={label}
      onClick={(e) => {
        e.preventDefault();
        openExternal(href);
      }}
      // A middle click goes the same way, not to the web view's own new-window handling.
      onAuxClick={(e) => {
        if (e.button !== 1) return;
        e.preventDefault();
        openExternal(href);
      }}
    >
      {children}
    </a>
  );
}

const CHECK_END = { same: "checkSame", failed: "checkFailed", busy: "checkBusy" } as const satisfies Record<string, ShellKey>;

function wordsFor(waiting: readonly WaitingWorkspace[]): readonly [ShellKey, ShellKey] {
  const unfinished = waiting.filter((w) => w.status === "not_ready").length;
  const many = waiting.length > 1;
  if (unfinished === waiting.length) return ["setupTitle", many ? "setupBodyMany" : "setupBody"];
  if (unfinished === 0) return [many ? "inactiveManyTitle" : "capInactiveTitle", many ? "inactiveBodyMany" : "inactiveBody"];
  return ["capNoWorkspaceTitle", "waitingBody"];
}

/**
 * Why no workspace is open, as far as the server's list says: each workspace whose setup is not
 * finished or that is inactive by name, with its console page, or that the person is in none, with
 * the page that creates one. The app checks again by itself while a setup is unfinished. When the
 * workspace in use is the one that cannot be opened, the person stays in it until they choose one
 * of the open ones offered here. Without that knowledge (an older server, a status this app does not know) it shows `fallback`.
 *
 * The card has no live role: its automatic checks stay silent, and only the person's own check
 * says how it ended.
 */
export function NoWorkspaceNotice({ fallback }: { fallback: { title: string; body: string } }) {
  const t = useT(shellMessages);
  const { capabilities } = useRuntime();
  const { listing } = useWorkspaceWatch();
  const current = useSession((s) => s.workspace);
  const canSwitch = useSession((s) => s.switcher !== null);
  const stuck = listing?.waiting.find((w) => w.id === current?.id);
  if (listing && stuck && listing.open.length > 0)
    return <ListedNotice waiting={[stuck]} empty={false} stuck={stuck} offers={canSwitch ? listing.open : []} />;
  if (!listing || listing.open.length > 0 || (!listing.empty && listing.waiting.length === 0)) {
    const { refresh } = capabilities;
    return (
      <StateNotice
        title={fallback.title}
        body={fallback.body}
        action={
          refresh && (
            <button type="button" className="btn" onClick={() => refresh()}>
              {t("retry")}
            </button>
          )
        }
      />
    );
  }
  return <ListedNotice waiting={listing.waiting} empty={listing.empty} />;
}

interface ListedNoticeProps extends Pick<WorkspaceListing, "waiting" | "empty"> {
  /** The workspace in use, when it is the one that cannot be opened while others can. */
  stuck?: WaitingWorkspace;
  /** Open workspaces the person may go to instead. */
  offers?: readonly SessionWorkspace[];
}

function ListedNotice({ waiting, empty, stuck, offers = [] }: ListedNoticeProps) {
  const t = useT(shellMessages);
  const { checking, result, over, check } = useWorkspaceWatch();
  const refused = useCertificateWarning() !== null;
  const origin = useNamedConsoleOrigin();
  const clearScopedData = useClearWorkspaceData();
  const titleId = useId();
  const card = useRef<HTMLElement>(null);
  useHeadingFocusAfter(card);
  const [title, body] = empty ? (["capNoWorkspaceTitle", "noneBody"] as const) : wordsFor(waiting);
  const mixed = title === "capNoWorkspaceTitle" && !empty;
  const create = empty ? consoleNewWorkspaceUrl(origin) : null;
  const automatic = waiting.some((w) => w.status === "not_ready");
  return (
    <section ref={card} className="card pad col" aria-labelledby={titleId} style={{ maxWidth: 560 }}>
      <div className="row" id={titleId}>
        <Chip>{t(title)}</Chip>
      </div>
      {waiting.length > 0 && (
        <ul className="col" style={{ listStyle: "none", margin: 0, padding: 0, gap: 10 }}>
          {waiting.map((w) => {
            const name = w.name || t("workspaceUnnamed");
            const href = consoleWorkspaceUrl(origin, w.id);
            return (
              <li key={w.id} className="row wrap" style={{ gap: "6px 12px" }}>
                <span style={{ flex: "1 1 180px", minWidth: 0, overflowWrap: "anywhere" }}>
                  <b>
                    <bdi>{name}</bdi>
                  </b>
                  {mixed && <span className="small sub">{` · ${t(w.status === "not_ready" ? "setupStatus" : "inactiveStatus")}`}</span>}
                </span>
                {href && (
                  <ConsoleLink href={href} label={t("openInConsoleNamed", { name: isolatedName(name) })}>
                    {t("openInConsole")}
                  </ConsoleLink>
                )}
              </li>
            );
          })}
        </ul>
      )}
      <div className="sub s13">{t(body)}</div>
      {automatic && <div className="sub small">{t(over ? "checksOver" : "checksItself")}</div>}
      {stuck && offers.length > 0 && (
        <>
          <div className="row wrap">
            {offers.map((w) => (
              <Button
                key={w.id}
                small
                style={{ maxWidth: "100%", whiteSpace: "normal", overflowWrap: "anywhere" }}
                onClick={() => void switchWorkspace(w, clearScopedData)}
              >
                {t("openNamed", { name: isolatedName(w.name || t("workspaceUnnamed")) })}
              </Button>
            ))}
          </div>
          <div className="sub small">{t("draftStays", { name: isolatedName(stuck.name || t("workspaceUnnamed")) })}</div>
        </>
      )}
      <div className="row wrap">
        {create && (
          <ConsoleLink href={create} primary>
            {t("createWorkspace")}
          </ConsoleLink>
        )}
        {/* Not disabled while it checks: that would drop the keyboard focus. */}
        <Button aria-disabled={checking} aria-busy={checking} onClick={check}>
          {t(empty ? "retry" : "checkAgain")}
        </Button>
        <span role="status" className="sub small">
          {result &&
            t(refused && result === "failed" ? "capCertificateBody" : stuck && result === "same" ? "checkSameHere" : CHECK_END[result])}
        </span>
      </div>
    </section>
  );
}
