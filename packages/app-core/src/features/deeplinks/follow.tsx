import { Button, Dialog } from "@dewee/ui";
import { useEffect, useState } from "react";
import { useLocation, useNavigate } from "react-router";
import { useRuntime, useT } from "../../runtime";
import { isolatedName } from "../../shell/isolated-name";
import { switchWorkspace, useClearWorkspaceData, useSession } from "../../shell/session";
import { ConfirmDialog } from "../start/confirm-dialog";
import { deepLinkMessages } from "./messages";

/** A conversation a host's link names, already validated by that host. */
export interface DeepLink {
  workspaceId: string;
  kind: "rooms" | "dm";
  roomId: string;
  messageId: string | null;
}

export interface DeepLinkHost {
  /** The link waiting, once; null when there is none. */
  take(): Promise<DeepLink | null>;
  /** Calls `listener` when a link may be waiting, also once on subscribing. Returns the unsubscribe. */
  subscribe(listener: () => void): () => void;
}

/** How long a link waits for the person to choose before it is forgotten. */
export const DEEP_LINK_TTL_MS = 5 * 60 * 1000;

export const deepLinkPath = (link: DeepLink): string =>
  `/${link.kind}/${encodeURIComponent(link.roomId)}${link.messageId ? `?message=${encodeURIComponent(link.messageId)}` : ""}`;

/**
 * Follows the host's links: opening one only shows a conversation. It is taken once someone is
 * signed in with a workspace open; for another workspace the person chooses whether to switch.
 * The server decides whether the conversation may be read, and the screen says when it may not.
 * The link is held in memory only.
 */
export function DeepLinkFollower() {
  const { deepLinks } = useRuntime();
  const t = useT(deepLinkMessages);
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const user = useSession((s) => s.user);
  const workspace = useSession((s) => s.workspace);
  const workspaces = useSession((s) => s.workspaces);
  const switching = useSession((s) => s.switchingTo !== null);
  const clearScopedData = useClearWorkspaceData();
  const ready = user !== null && workspace !== null && !switching && pathname !== "/login";
  /** Grows each time the host says a link may be waiting. */
  const [told, setTold] = useState(0);
  const [pending, setPending] = useState<{ link: DeepLink; until: number } | null>(null);

  useEffect(() => deepLinks?.subscribe(() => setTold((n) => n + 1)), [deepLinks]);

  // Signed out, a link stays with the host, which forgets it in its own time.
  useEffect(() => {
    if (!deepLinks || !ready || told === 0) return;
    deepLinks.take().then(
      (link) => {
        if (link) setPending({ link, until: Date.now() + DEEP_LINK_TTL_MS });
      },
      (error: unknown) => console.warn("Dewee could not read the link", error),
    );
  }, [deepLinks, ready, told]);

  // Another person signing in here must not get it.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the person is what forgets it
  useEffect(() => () => setPending(null), [user?.id]);

  const here = pending !== null && workspace?.id === pending.link.workspaceId;
  useEffect(() => {
    if (!pending || !ready || !here) return;
    setPending(null);
    if (Date.now() <= pending.until) void navigate(deepLinkPath(pending.link));
  }, [pending, ready, here, navigate]);

  const target = pending && !here ? workspaces.find((w) => w.id === pending.link.workspaceId) : undefined;
  const open = ready && pending !== null && !here;
  const dismiss = () => setPending(null);
  if (!target)
    return (
      <Dialog open={open} onClose={dismiss} title={t("unavailableTitle")}>
        <div className="pad col" style={{ gap: 12, padding: 22 }}>
          <h2 className="h2">{t("unavailableTitle")}</h2>
          <div className="sub s13">{t("unavailableBody")}</div>
          <div className="row" style={{ justifyContent: "flex-end" }}>
            <Button variant="primary" onClick={dismiss}>
              {t("close")}
            </Button>
          </div>
        </div>
      </Dialog>
    );
  return (
    <ConfirmDialog
      open={open}
      title={t("otherTitle")}
      body={t("otherBody", { name: isolatedName(target.name) })}
      cancelLabel={t("cancel")}
      confirmLabel={t("switch")}
      onCancel={dismiss}
      onConfirm={() => void switchWorkspace(target, clearScopedData)}
    />
  );
}
