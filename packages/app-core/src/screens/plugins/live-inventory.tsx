import { type InstalledKind, relayCodeOf } from "@dewee/core";
import { Button, Chip, Dialog, Skeleton, StateNotice } from "@dewee/ui";
import { useQueryClient } from "@tanstack/react-query";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { Link } from "react-router";
import { laneMessages } from "../../features/agents/messages";
import { LoadError } from "../../features/agents/ui";
import { AppIcon } from "../../features/apps/components";
import { useT } from "../../runtime";
import { withdraws } from "../../shared/held-read";
import { useReadFailure } from "../../shared/read-failure";
import { refetchPressed } from "../../shared/read-retry";
import { RetryAction } from "../../shared/retry-action";
import { useSession } from "../../shell/session";
import type { ConnectorStatus, InstalledItem, LiveConnector } from "./inventory";
import { pluginsMessages } from "./messages";
import { ReconnectFlow } from "./reconnect";
import { type AttemptScope, reconnectAttempts } from "./reconnect-attempts";
import { useConnectors, useInstalled } from "./use-inventory";

const STATUS_TONE: Record<ConnectorStatus, "ok" | "warn" | "bad" | "neutral"> = {
  connected: "ok",
  enabled: "ok",
  pending: "warn",
  authorization_required: "bad",
  reauthorization_required: "bad",
  awaiting_consent: "warn",
  inbound_unverifiable: "warn",
  disabled: "neutral",
  unknown: "warn",
};
const ITEM_STATUSES = new Set(["active", "disabled", "missing_dependencies", "installed"]);

/**
 * A failed inventory read. A member the server refuses is told who can give access, without a
 * retry: the refusal is an answer, not a failure. Every other failure uses the shared notice.
 */
function InventoryLoadError({ error, deniedBody, onRetry }: { error: unknown; deniedBody: string; onRetry: () => void }) {
  const tl = useT(laneMessages);
  const failure = useReadFailure(error);
  if (failure.kind === "denied" && relayCodeOf(error) !== "scope_required" && !failure.noAnswer) {
    return (
      <StateNotice
        title={tl("deniedTitle")}
        body={deniedBody}
        action={
          <Link className="btn" to="/">
            {tl("backHome")}
          </Link>
        }
      />
    );
  }
  return <LoadError error={error} onRetry={onRetry} />;
}

function StaleNote({ error, onRetry }: { error: unknown; onRetry: () => void }) {
  const t = useT(pluginsMessages);
  const failure = useReadFailure(error);
  return (
    <div className="row wrap small muted" role="status">
      <span className="grow">{t("stale")}</span>
      {failure.retryable && <RetryAction failure={failure} error={error} onRetry={onRetry} className="btn btn-sm" />}
    </div>
  );
}

function ConnectorCard({ connector, onReconnect }: { connector: LiveConnector; onReconnect: (connector: LiveConnector) => void }) {
  const t = useT(pluginsMessages);
  const titleId = `connector-${connector.id}`;
  const mono = connector.name.slice(0, 2).toUpperCase();
  return (
    <article className="card pad col" aria-labelledby={titleId}>
      <div className="row">
        <AppIcon name={connector.name} mono={mono} size={36} />
        <div className="grow" style={{ minWidth: 0 }}>
          <b id={titleId}>{connector.name}</b>
          <div className="small muted">{t(`liveKind_${connector.kind}`, { transport: connector.transport })}</div>
        </div>
        <Chip tone={STATUS_TONE[connector.status]}>{t(`live_${connector.status}`)}</Chip>
      </div>
      {connector.lastErrorCode && (
        <div className="small muted">
          <span className="mono">{t("lastError", { code: connector.lastErrorCode })}</span>
        </div>
      )}
      {/* The server sets this only when its reconnect can hand the person to the console. */}
      {connector.needsReconnect && (
        <div className="row">
          <Button small aria-label={t("reconnectFor", { name: connector.name })} onClick={() => onReconnect(connector)}>
            {t("reconnect")}
          </Button>
        </div>
      )}
    </article>
  );
}

/**
 * The workspace's MCP servers and channels, and the reconnect dialog. The dialog sits outside the
 * list's states, so a re-read that fails for a passing reason while it is open never closes it. It
 * belongs to the server, account and workspace it was opened under: a change of any drops it,
 * and so does a re-read that withdraws the list (a refusal, a sign-out, the group switched off).
 * Closing it, by any means, keeps an action in flight or not confirmed (`reconnectAttempts`), so
 * opening it again resumes that action and never sends a second write under a new key.
 */
function Connectors() {
  const t = useT(pluginsMessages);
  const qc = useQueryClient();
  const server = useSession((s) => s.server ?? "");
  const principal = useSession((s) => s.user?.id ?? "");
  const ws = useSession((s) => s.workspace?.id ?? "none");
  const list = useConnectors();
  const [reconnecting, setReconnecting] = useState<{ scope: AttemptScope; connector: LiveConnector } | null>(null);
  const current = useRef(reconnecting);
  current.current = reconnecting;
  // Stable, so the dialog keeps focus while it is open.
  const close = useRef(() => {
    const was = current.current;
    if (was) reconnectAttempts(qc).closed(was.scope, was.connector.id);
    setReconnecting(null);
  }).current;
  const withdrawn = list.isError && withdraws(list.failure);
  const opened = reconnecting?.scope;
  const open = opened !== undefined && opened.server === server && opened.principal === principal && opened.ws === ws && !withdrawn;
  // Not shown again when the list comes back: the person opens it again from the list.
  useEffect(() => {
    if (withdrawn) close();
  }, [withdrawn, close]);
  return (
    <>
      <ConnectorList onReconnect={(connector) => setReconnecting({ scope: { server, principal, ws }, connector })} />
      <Dialog open={open} onClose={close} title={t("reconnectTitle", { name: reconnecting?.connector.name ?? "" })}>
        {open && reconnecting && (
          <ReconnectFlow key={`${principal}:${ws}:${reconnecting.connector.id}`} connector={reconnecting.connector} onClose={close} />
        )}
      </Dialog>
    </>
  );
}

/** The workspace's MCP servers and channels, as the server reports them. */
function ConnectorList({ onReconnect }: { onReconnect: (connector: LiveConnector) => void }) {
  const t = useT(pluginsMessages);
  const list = useConnectors();
  if (list.isPending) return <Skeleton lines={4} />;
  // A refusal withdraws what was read: nothing from before stays beside the notice.
  if (list.isError && (withdraws(list.failure) || !list.data)) {
    return <InventoryLoadError error={list.error} deniedBody={t("deniedConnectors")} onRetry={() => void refetchPressed(list)} />;
  }
  const { connectors, truncated } = list.data ?? { connectors: [], truncated: false };
  return (
    <>
      {list.stale && <StaleNote error={list.error} onRetry={() => void refetchPressed(list)} />}
      {connectors.length === 0 ? (
        <StateNotice title={t("emptyTitle")} body={t("emptyBody")} />
      ) : (
        <section
          aria-label={t("connectorsLabel")}
          style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(min(280px, 100%), 1fr))", gap: 14 }}
        >
          {connectors.map((c) => (
            <ConnectorCard key={c.id} connector={c} onReconnect={onReconnect} />
          ))}
        </section>
      )}
      {truncated && (
        <div className="small muted" role="status">
          {t("truncated")}
        </div>
      )}
    </>
  );
}

function ItemStatus({ status }: { status: string }) {
  const t = useT(pluginsMessages);
  if (!ITEM_STATUSES.has(status)) return <span className="mono">{status}</span>;
  return <span>{t(`item_${status as "active" | "disabled" | "missing_dependencies" | "installed"}`)}</span>;
}

function InstalledTable({ items, caption }: { items: InstalledItem[]; caption: string }) {
  const t = useT(pluginsMessages);
  return (
    <div className="card" style={{ overflowX: "auto" }}>
      <table className="tbl" style={{ minWidth: 480 }}>
        <caption className="sr">{caption}</caption>
        <thead>
          <tr>
            <th scope="col">{t("colName")}</th>
            <th scope="col">{t("colVersion")}</th>
            <th scope="col">{t("colSource")}</th>
            <th scope="col">{t("colStatus")}</th>
          </tr>
        </thead>
        <tbody>
          {items.map((item) => (
            <tr key={`${item.source}:${item.name}:${item.version}`}>
              <td>{item.name}</td>
              <td className="mono">{item.version || <span className="muted">{t("noVersion")}</span>}</td>
              <td className="mono">{item.source}</td>
              <td>
                <ItemStatus status={item.status} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** One installed kind, read and refused on its own: a member may see skills but not packages. */
function Installed({ kind }: { kind: InstalledKind }) {
  const t = useT(pluginsMessages);
  const list = useInstalled(kind);
  const headingId = `installed-${kind}`;
  let body: ReactNode;
  if (list.isPending) body = <Skeleton lines={3} />;
  else if (list.isError && (withdraws(list.failure) || !list.data)) {
    body = (
      <InventoryLoadError
        error={list.error}
        deniedBody={kind === "skill" ? t("deniedSkills") : t("deniedPackages")}
        onRetry={() => void refetchPressed(list)}
      />
    );
  } else {
    const { items, truncated, unavailableSources } = list.data ?? { items: [], truncated: false, unavailableSources: [] };
    body = (
      <>
        {list.stale && <StaleNote error={list.error} onRetry={() => void refetchPressed(list)} />}
        {unavailableSources.length > 0 && (
          <div className="small muted" role="status">
            {t("packagesUnlisted", { sources: unavailableSources.join(", ") })}
          </div>
        )}
        {items.length === 0 ? (
          <StateNotice title={kind === "skill" ? t("skillsEmpty") : t("packagesEmpty")} />
        ) : (
          <InstalledTable items={items} caption={kind === "skill" ? t("skillsCaption") : t("packagesCaption")} />
        )}
        {truncated && (
          <div className="small muted" role="status">
            {t("truncated")}
          </div>
        )}
      </>
    );
  }
  return (
    <section aria-labelledby={headingId} className="col" style={{ gap: 10 }}>
      <h2 id={headingId} className="divider eyebrow" style={{ margin: 0 }}>
        {kind === "skill" ? t("skills") : t("packages")}
      </h2>
      {body}
    </section>
  );
}

/**
 * The Connectors screen on a server that serves the connectors group: its MCP servers and channels,
 * then its installed skills and packages. Each read is checked on the server and refused on its
 * own. A connector the server says needs reconnecting offers Reconnect, which hands the person
 * to the Dewee console after a confirmation (`ReconnectFlow`).
 */
export function LiveInventory() {
  return (
    <>
      <Connectors />
      <Installed kind="skill" />
      <Installed kind="package" />
    </>
  );
}
