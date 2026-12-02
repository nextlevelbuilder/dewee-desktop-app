/**
 * The web app signed in through the BFF, as the entry point mounts it: the shell's
 * workspace menu, the watch on other tabs and the page stop, around `app`. The bridge and the
 * watch start at once (the shell reads the workspace list from its first render). When the
 * page's account ends on this device, both stop before the shell's session end runs, so
 * nothing of the account is published to the shell again.
 */
import { endAccountOnDevice, type SignedInAccount } from "@dewee/app-core";
import type { Locale } from "@dewee/core";
import type { ReactNode } from "react";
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
  useLocale,
  endAccount,
  children,
}: {
  adapter: BffParts["adapter"];
  useLocale: () => Locale;
  endAccount: (account: SignedInAccount) => void;
  children: ReactNode;
}) {
  return (
    <PageStopGate adapter={adapter} locale={useLocale()} endAccount={endAccount}>
      {children}
    </PageStopGate>
  );
}

/** Starts the bridge and the watch, and returns the element to render. */
export function bffApp(bff: BffParts, app: ReactNode, opts: BffAppOptions): ReactNode {
  const stopWorkspaces = connectWorkspaces(bff.adapter);
  const stopWatching = watchOtherTabs(bff.adapter, opts.tabs);
  const end = opts.endAccount ?? endAccountOnDevice;
  const endAccount = (account: SignedInAccount) => {
    stopWatching();
    stopWorkspaces();
    end(account);
  };
  return (
    <Stoppable adapter={bff.adapter} useLocale={opts.useLocale} endAccount={endAccount}>
      {app}
    </Stoppable>
  );
}
