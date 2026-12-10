import { Button } from "@dewee/ui";
import { type RefObject, useCallback, useEffect, useId, useRef, useState } from "react";
import { SignOutConfirm } from "../../features/conversation/sign-out-confirm";
import { discardIfGone } from "../../features/conversation/verified-key";
import type { LocalCopyNotice, SignInAdapter } from "../../features/start/sign-in-adapter";
import type { SignedInAccount } from "../../features/start/sign-in-flow";
import { useT } from "../../runtime";
import { loginMessages } from "./messages";
import { useNoticeText } from "./sign-in-text";

/**
 * How removing a stored account ended.
 * - `removed`: signed out and gone from the accounts stored here.
 * - `local-copy-pending`: signed out and no longer listed, but the secure store refused to
 *   delete the saved sign-in; the host recorded that and deletes it later.
 * - `local-copy-kept`: the same, but the host could not record it either, so the account
 *   may be listed again after a restart.
 * - `still-stored`: still listed, or the list could not be read; nothing was discarded.
 */
export type RemovalOutcome = "removed" | LocalCopyNotice | "still-stored";

/**
 * Signs `account` out and reports whether it is gone from the accounts stored here. It is
 * not the active account, so no session change can prove it: only the stored list can
 * (`discardIfGone`), and only then is what this device kept for it discarded.
 */
export async function removeStoredAccount(adapter: SignInAdapter, account: SignedInAccount): Promise<RemovalOutcome> {
  let left: LocalCopyNotice | undefined;
  try {
    left = (await adapter.signOut(account.id, new AbortController().signal)) ?? undefined;
  } catch (error) {
    // The stored list below is the outcome.
    console.warn("Sign-out did not complete", error);
  }
  // A sign-out that resolved, with or without a notice, proves nothing until the list does.
  if (!(await discardIfGone(adapter, account))) return "still-stored";
  return left ?? "removed";
}

type Removal = { phase: "busy" | "failed"; label: string };

export interface AccountRemovals {
  phaseOf(id: string): Removal["phase"] | null;
  /** False once the account was removed, until the next list arrives. */
  shown(id: string): boolean;
  /** The account whose confirmation is open, if any. */
  asking: string | null;
  ask(id: string | null): void;
  /** Signs the account out after the person confirmed. */
  remove(account: SignedInAccount, label: string): void;
  /** The id of the account's button, so focus can return to it. */
  buttonId(id: string): string;
  /** The last removal's outcome, for the card's live region; cleared by the next action. */
  said: string;
}

/**
 * Removals of excluded accounts, kept by account id above the rows, with the open
 * confirmation. A success hides the account's row at once and reloads the list, which
 * keeps the other rows (and an open confirmation, and focus on them) until the new list
 * arrives. After a success, focus that was on the removed account's button (or lost) moves
 * to `heading`; after a failure, focus that was lost returns to the account's button.
 */
export function useAccountRemovals({
  adapter,
  accounts,
  failed,
  reload,
  heading,
}: {
  adapter: SignInAdapter | null;
  accounts: readonly SignedInAccount[] | null;
  /** The last list failed to load, so `accounts` names none. */
  failed: boolean;
  reload(): void;
  heading: RefObject<HTMLElement | null>;
}): AccountRemovals {
  const t = useT(loginMessages);
  const noticeText = useNoticeText();
  const [removals, setRemovals] = useState<ReadonlyMap<string, Removal>>(new Map());
  const [gone, setGone] = useState<ReadonlySet<string>>(new Set());
  const [asking, setAsking] = useState<string | null>(null);
  const [said, setSaid] = useState("");
  const prefix = useId();
  const buttonId = (id: string) => `${prefix}-remove-${id}`;
  const wantFocus = useRef<{ heading: true } | { id: string } | null>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  // A focus request waits for its target to be mounted.
  useEffect(() => {
    const want = wantFocus.current;
    if (!want) return;
    const target = "heading" in want ? heading.current : document.getElementById(buttonId(want.id));
    if (!target?.isConnected) return;
    wantFocus.current = null;
    target.focus();
  });

  // Each list loaded after a removal is the truth. A failure stays said while the account is
  // still stored; once a loaded list no longer has it, there is nothing left to retry. A
  // removed account is hidden only until the next list, which shows it if it is back. A list
  // that failed to load says nothing about the accounts, but its rows (and so any open
  // confirmation) are gone, and a confirmation must never reopen by itself.
  useEffect(() => {
    if (!accounts) return;
    if (failed) {
      setAsking(null);
      return;
    }
    const listed = (id: string) => accounts.some((a) => a.id === id);
    setRemovals((now) => {
      const kept = [...now].filter(([id, r]) => r.phase === "busy" || listed(id));
      return kept.length === now.size ? now : new Map(kept);
    });
    setGone((now) => (now.size ? new Set() : now));
    setAsking((id) => (id && !listed(id) ? null : id));
  }, [accounts, failed]);

  const set = (id: string, removal: Removal | null) =>
    setRemovals((now) => {
      const next = new Map(now);
      if (removal) next.set(id, removal);
      else next.delete(id);
      return next;
    });

  // Stable, so the dialog's cancel handler is too.
  const ask = useCallback((id: string | null) => {
    if (id) setSaid("");
    setAsking(id);
  }, []);

  const remove = (account: SignedInAccount, label: string) => {
    if (!adapter) return;
    // The outcome said last was cleared when this confirmation opened.
    setAsking(null);
    set(account.id, { phase: "busy", label });
    void removeStoredAccount(adapter, account).then((outcome) => {
      if (!mounted.current) return;
      const active = document.activeElement;
      const lost = !active || active === document.body || !active.isConnected;
      if (outcome === "still-stored") {
        set(account.id, { phase: "failed", label });
        if (lost) wantFocus.current = { id: account.id };
        return;
      }
      set(account.id, null);
      setGone((now) => new Set(now).add(account.id));
      setSaid(outcome === "removed" ? t("removedExcluded", { account: label }) : noticeText(outcome, label));
      if (lost || active?.id === buttonId(account.id)) wantFocus.current = { heading: true };
      reload();
    });
  };

  return {
    phaseOf: (id) => removals.get(id)?.phase ?? null,
    shown: (id) => !gone.has(id),
    asking,
    ask,
    remove,
    buttonId,
    said,
  };
}

/**
 * Signs out a stored account whose server the organization does not allow on this device,
 * so its sign-in does not stay in the secure store for as long as the lock holds. The host
 * revokes it on the server when it can and deletes the device's copy, or marks it for
 * deletion when the secure store refuses; what this device kept for the account goes with
 * it. The removal's state lives in `removals`, above the row.
 */
export function RemoveExcludedAccount({
  account,
  label,
  disabled,
  removals,
}: {
  account: SignedInAccount;
  /** The account as the list names it. */
  label: string;
  disabled: boolean;
  removals: AccountRemovals;
}) {
  const t = useT(loginMessages);
  const { ask } = removals;
  const cancel = useCallback(() => ask(null), [ask]);
  const phase = removals.phaseOf(account.id);
  const busy = phase === "busy";
  return (
    <>
      {/* Busy, not disabled: focus stays on it when the dialog closes, and its click does nothing. */}
      <Button
        id={removals.buttonId(account.id)}
        small
        variant="danger"
        disabled={disabled}
        aria-disabled={busy ? "true" : undefined}
        aria-label={t("removeExcludedFor", { account: label })}
        onClick={(e) => {
          if (busy) {
            e.preventDefault();
            return;
          }
          removals.ask(account.id);
        }}
      >
        {busy ? t("removingExcluded") : t("removeExcluded")}
      </Button>
      {phase === "failed" && (
        <div className="small" role="alert" style={{ color: "var(--danger)", flexBasis: "100%" }}>
          {t("removeExcludedFailed", { account: label })}
        </div>
      )}
      <SignOutConfirm
        account={account}
        open={removals.asking === account.id}
        onCancel={cancel}
        onConfirm={() => removals.remove(account, label)}
      >
        {t("removeExcludedBody")}
      </SignOutConfirm>
    </>
  );
}
