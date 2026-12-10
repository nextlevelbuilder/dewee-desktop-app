import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { useT } from "../../runtime";
import { ConfirmDialog } from "../start/confirm-dialog";
import type { SignInAdapter } from "../start/sign-in-adapter";
import type { SignedInAccount } from "../start/sign-in-flow";
import { convMessages } from "./messages";
import { unsentCounts, unsentTotal, useDescribeUnsent, useUnsentCounts } from "./unsent";

/**
 * The sign-out confirmation every sign-out path shares (Settings, the avatar menu and its
 * Try again), so what it says about unsent text cannot drift between them. It names the
 * account and, when signing it out would discard unsent messages, drafts or attached files, says how many,
 * with the shared count from `unsent.ts`. Cancel is focused first.
 */
export function SignOutConfirm({
  account,
  open,
  children,
  onCancel,
  onConfirm,
}: {
  account: SignedInAccount;
  open: boolean;
  /** What this path adds before the unsent count (Settings explains what signing out removes). */
  children?: ReactNode;
  onCancel(): void;
  onConfirm(): void;
}) {
  const t = useT(convMessages);
  const unsent = useUnsentCounts(account);
  const describe = useDescribeUnsent();
  const name = account.workspace ? `${account.user.name} · ${account.workspace.name}` : account.user.name;
  let warning: string | null = null;
  if (unsentTotal(unsent) > 0) {
    const { what, one } = describe(unsent);
    warning = t(one ? "signOutUnsentOne" : "signOutUnsentOther", { what });
  }
  return (
    <ConfirmDialog
      open={open}
      destructive
      title={t("signOutTitle", { account: name })}
      body={
        <>
          {children}
          {warning && <strong style={{ display: "block", marginTop: children ? 6 : 0 }}>{warning}</strong>}
        </>
      }
      cancelLabel={t("signOutCancel")}
      confirmLabel={t("signOutConfirm")}
      onCancel={onCancel}
      onConfirm={onConfirm}
    />
  );
}

function sameAccount(a: SignedInAccount, b: SignedInAccount): boolean {
  return a.server === b.server && a.where === b.where && a.id === b.id;
}

/**
 * For one-click sign-out paths (the avatar menu and its Try again): `request` signs out at
 * once when nothing unsent would be lost, and otherwise asks first with `SignOutConfirm`,
 * signing out only on confirm. Render `dialog` next to the control. `skip` (a sign-out
 * already running, say) makes a request do nothing. `returnFocus` names where focus goes
 * after Cancel when the control that asked is gone (a menu item in a closed menu).
 */
export function useSignOutConfirm(
  adapter: SignInAdapter | null,
  signOutNow: () => void,
  skip: () => boolean,
  returnFocus?: () => HTMLElement | null,
): { request(): void; dialog: ReactNode } {
  const [asking, setAsking] = useState<SignedInAccount | null>(null);
  const cancelled = useRef(false);
  // The dialog gives focus back to the control that opened it when it is still there;
  // otherwise focus would fall to the page.
  useEffect(() => {
    if (asking || !cancelled.current) return;
    cancelled.current = false;
    const active = document.activeElement;
    if (!active || active === document.body) returnFocus?.()?.focus();
  }, [asking, returnFocus]);
  const request = useCallback(() => {
    if (skip()) return;
    const session = adapter?.getSession();
    const account = session?.status === "signed-in" ? session.account : null;
    if (account && unsentTotal(unsentCounts(account)) > 0) setAsking(account);
    else signOutNow();
  }, [adapter, signOutNow, skip]);
  const dialog = asking ? (
    <SignOutConfirm
      account={asking}
      open
      onCancel={() => {
        cancelled.current = true;
        setAsking(null);
      }}
      onConfirm={() => {
        setAsking(null);
        // Sign out only the account the question named; if another is active now, ask again.
        const now = adapter?.getSession();
        if (now?.status === "signed-in" && sameAccount(now.account, asking)) signOutNow();
      }}
    />
  ) : null;
  return { request, dialog };
}
