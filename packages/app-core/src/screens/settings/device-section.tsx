import { Button, Icon } from "@dewee/ui";
import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useState } from "react";
import { formatBytes } from "../../features/start/build-info";
import { ConfirmDialog } from "../../features/start/confirm-dialog";
import { useLocale, useRuntime, useT } from "../../runtime";
import { ToggleRow } from "./appearance-section";
import { settingsMessages } from "./messages";

/** Storage the browser or WebView reports for this origin; null when not reported. */
function useStorageUsage(refreshKey: number): number | null {
  const [usage, setUsage] = useState<number | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: refreshKey re-measures after clearing
  useEffect(() => {
    let cancelled = false;
    const estimate = typeof navigator !== "undefined" ? navigator.storage?.estimate : undefined;
    if (typeof estimate !== "function") return;
    navigator.storage
      .estimate()
      .then((e) => {
        if (!cancelled) setUsage(typeof e.usage === "number" ? e.usage : null);
      })
      .catch(() => {
        if (!cancelled) setUsage(null);
      });
    return () => {
      cancelled = true;
    };
  }, [refreshKey]);
  return usage;
}

export function DeviceSection() {
  const t = useT(settingsMessages);
  const locale = useLocale();
  const { platform } = useRuntime();
  const queryClient = useQueryClient();
  const [confirming, setConfirming] = useState(false);
  const [cleared, setCleared] = useState(false);
  const [refreshKey, setRefreshKey] = useState(0);
  const usage = useStorageUsage(refreshKey);
  const cancel = useCallback(() => setConfirming(false), []);
  const clear = () => {
    queryClient.clear();
    setConfirming(false);
    setCleared(true);
    setRefreshKey((k) => k + 1);
  };
  return (
    <section className="card pad col" style={{ gap: 12 }} aria-labelledby="settings-privacy">
      <b id="settings-privacy">{t("privacy")}</b>
      <ToggleRow
        label={t("offlineHistory")}
        hint={platform === "desktop" ? t("offlineHistoryDesktop") : t("offlineHistoryWeb")}
        checked={false}
        disabled
      />
      <div className="row wrap s13">
        <span className="grow">
          {usage === null ? t("storageUnknown") : t("storage", { size: formatBytes(usage, locale) })}
          <span className="small muted" style={{ display: "block" }}>
            {t("storageHint")}
          </span>
        </span>
      </div>
      <div className="row wrap s13">
        <span className="grow">
          {t("clearCache")}
          <span className="small muted" style={{ display: "block" }}>
            {t("clearCacheHint")}
          </span>
        </span>
        <Button small onClick={() => setConfirming(true)}>
          {t("confirmClear")}
        </Button>
      </div>
      {cleared && (
        <div className="row small" role="status">
          <span style={{ color: "var(--success)" }}>
            <Icon name="check" size={16} strokeWidth={2.4} />
          </span>
          <span className="sub">{t("clearCacheDone")}</span>
        </div>
      )}
      <ToggleRow label={t("crashReports")} hint={t("crashReportsHint")} checked={false} disabled />
      <ConfirmDialog
        open={confirming}
        title={t("clearCacheConfirmTitle")}
        body={t("clearCacheConfirmBody")}
        cancelLabel={t("cancel")}
        confirmLabel={t("confirmClear")}
        onCancel={cancel}
        onConfirm={clear}
      />
    </section>
  );
}
