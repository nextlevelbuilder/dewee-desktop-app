import { Button, Dialog } from "@dewee/ui";
import { useEffect, useRef, useState } from "react";
import { useLocation } from "react-router";
import { useT } from "../runtime";
import { shellMessages } from "./messages";
import { hasUnsentDraft, usePwa, useUpdatePostponed } from "./pwa";

/** Explains Add to Home Screen on iOS, where browsers offer no install prompt. */
export function IosInstallHelp({ open, onClose }: { open: boolean; onClose: () => void }) {
  const t = useT(shellMessages);
  return (
    <Dialog open={open} onClose={onClose} title={t("iosInstallTitle")}>
      <div className="col pad">
        <h2 className="h3" style={{ margin: 0 }}>
          {t("iosInstallTitle")}
        </h2>
        <p className="sub s13" style={{ margin: 0 }}>
          {t("iosInstallBody")}
        </p>
        <div className="row">
          <Button variant="primary" onClick={onClose}>
            {t("gotIt")}
          </Button>
        </div>
      </div>
    </Dialog>
  );
}

/** Install entry point: the browser prompt where offered, the Share-sheet explanation on iOS. */
export function useInstallAction(openIosHelp: () => void): () => void {
  const { host, snapshot } = usePwa();
  return () => {
    if (snapshot.install === "available") void host.promptInstall();
    else if (snapshot.install === "ios-manual") openIosHelp();
  };
}

function UpdatePrompt() {
  const t = useT(shellMessages);
  const { host, snapshot } = usePwa();
  const postponed = useUpdatePostponed((s) => s.postponed);
  const location = useLocation();
  const [blockedByDraft, setBlockedByDraft] = useState(false);
  const elsewhere = snapshot.reloadRequired;
  // Reload on the next page change: after Later, or once another tab activated the update.
  const onNextPage = elsewhere || (postponed && snapshot.updateReady);
  const fromPath = useRef(location.pathname);

  // Remember the page where waiting began, so only a later page change applies it.
  useEffect(() => {
    if (!onNextPage) fromPath.current = location.pathname;
  }, [onNextPage, location.pathname]);

  // Never while the user is mid-draft; the next draft-free page change will do.
  useEffect(() => {
    if (!onNextPage || location.pathname === fromPath.current) return;
    if (!hasUnsentDraft()) void host.applyUpdate();
  }, [location.pathname, onNextPage, host]);

  if (!(snapshot.updateReady || elsewhere) || postponed) return null;
  const reloadNow = () => {
    if (hasUnsentDraft()) {
      setBlockedByDraft(true);
      return;
    }
    void host.applyUpdate();
  };
  return (
    <div className="card lift pad" role="status">
      <div className="col grow" style={{ gap: 2 }}>
        <b className="s13">{elsewhere ? t("updatedElsewhereTitle") : t("updateTitle")}</b>
        <span className="small muted">{blockedByDraft ? t("updateDraft") : elsewhere ? t("updatedElsewhereBody") : t("updateBody")}</span>
      </div>
      <Button variant="ghost" small onClick={() => useUpdatePostponed.setState({ postponed: true })}>
        {t("later")}
      </Button>
      <Button variant="primary" small onClick={reloadNow}>
        {t("reloadNow")}
      </Button>
    </div>
  );
}

function InstallHint({ onInstall }: { onInstall(): void }) {
  const t = useT(shellMessages);
  const { host, snapshot } = usePwa();
  const ios = snapshot.install === "ios-manual";
  if (snapshot.installHintDismissed || (snapshot.install !== "available" && !ios)) return null;
  return (
    <div className="card lift pad" role="status">
      <div className="col grow" style={{ gap: 2 }}>
        <b className="s13">{ios ? t("iosInstallTitle") : t("installApp")}</b>
        <span className="small muted">{ios ? t("iosInstallBody") : t("installHintBody")}</span>
      </div>
      <Button variant="ghost" small onClick={() => host.dismissInstallHint()}>
        {ios ? t("gotIt") : t("notNow")}
      </Button>
      {!ios && (
        <Button
          variant="primary"
          small
          onClick={() => {
            host.dismissInstallHint();
            onInstall();
          }}
        >
          {t("install")}
        </Button>
      )}
    </div>
  );
}

/** Non-blocking install and update prompts. They never take focus. */
export function PwaPrompts({ onInstall }: { onInstall(): void }) {
  return (
    <div className="toast-stack">
      <UpdatePrompt />
      <InstallHint onInstall={onInstall} />
    </div>
  );
}
