/**
 * The web app signed in through the BFF, as the entry point mounts it: the shell's
 * workspace menu, the watch on other tabs and the page stop, around `app`. The bridge starts
 * at once (the shell reads the workspace list from its first render); the watch runs while
 * the app is mounted. When the page's account ends on this device, both stop before the
 * shell's session end runs, so nothing of the account is published to the shell again and
 * nothing more is read for it.
 */
import { endAccountOnDevice, type SignedInAccount } from "@dewee/app-core";
import type { Locale } from "@dewee/core";
import { type ReactNode, useCallback, useEffect, useRef } from "react";
import type { BffParts } from "./bff-runtime";
import { type TabEnvironment, watchOtherTabs } from "./other-tabs";
import { PageStopGate } from "./page-stop";
import { connectWorkspaces } from "./workspace-bridge";

export interface BffAppOptions {
  /** Reads the interface language; a hook, so the page stop follows a change. */
  useLocale: () => Locale;
  /** Ends an account on this device; the shell's own by default. */
  endAccount?: (account: SignedInAccount) => void;
  tabs?: TabEnvironment;
}

function Stoppable({
  adapter,
  tabs,
  useLocale,
  endAccount,
  children,
}: {
  adapter: BffParts["adapter"];
  tabs: TabEnvironment | undefined;
  useLocale: () => Locale;
  endAccount: (account: SignedInAccount) => void;
  children: ReactNode;
}) {
  const stopWatching = useRef<(() => void) | null>(null);
  const ended = useRef(false);
  useEffect(() => {
    if (ended.current) return;
    const stop = watchOtherTabs(adapter, tabs);
    stopWatching.current = stop;
    return () => {
      stop();
      if (stopWatching.current === stop) stopWatching.current = null;
    };
  }, [adapter, tabs]);
  const end = useCallback(
    (account: SignedInAccount) => {
      ended.current = true;
      stopWatching.current?.();
      stopWatching.current = null;
      endAccount(account);
    },
    [endAccount],
  );
  return (
    <PageStopGate adapter={adapter} locale={useLocale()} endAccount={end}>
      {children}
    </PageStopGate>
  );
}

/** Starts the bridge, and returns the element to render, which watches other tabs while mounted. */
export function bffApp(bff: BffParts, app: ReactNode, opts: BffAppOptions): ReactNode {
  const stopWorkspaces = connectWorkspaces(bff.adapter);
  const end = opts.endAccount ?? endAccountOnDevice;
  const endAccount = (account: SignedInAccount) => {
    stopWorkspaces();
    end(account);
  };
  return (
    <Stoppable adapter={bff.adapter} tabs={opts.tabs} useLocale={opts.useLocale} endAccount={endAccount}>
      {app}
    </Stoppable>
  );
}
