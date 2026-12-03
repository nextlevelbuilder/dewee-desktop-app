import { Button } from "@dewee/ui";
import { type RefObject, useCallback, useEffect, useId, useRef, useState } from "react";
import { SignOutConfirm } from "../../features/conversation/sign-out-confirm";
import { discardIfGone } from "../../features/conversation/verified-key";
import type { SignInAdapter } from "../../features/start/sign-in-adapter";
import { type SignedInAccount, SignInFailure } from "../../features/start/sign-in-flow";
import { useT } from "../../runtime";
import { loginMessages } from "./messages";
import { useStoreName } from "./sign-in-text";

/**
 * How removing a stored account ended.
 * - `removed`: signed out and gone from the accounts stored here.
 * - `copy-pending`: signed out and no longer listed, but the secure store refused to delete
 *   the saved sign-in; the host withholds it and deletes it later when it can.
 * - `still-stored`: still listed, or the list could not be read; nothing was discarded.
 */
export type RemovalOutcome = "removed" | "copy-pending" | "still-stored";

/**
 * Signs `account` out and reports whether it is gone from the accounts stored here. It is
 * not the active account, so no session change can prove it: only the stored list can
 * (`discardIfGone`), and only then is what this device kept for it discarded.
 */
export async function removeStoredAccount(adapter: SignInAdapter, account: SignedInAccount): Promise<RemovalOutcome> {
  let storeRefused = false;
  try {
    await adapter.signOut(account.id, new AbortController().signal);
  } catch (error) {
    // The stored list below is the outcome; a store refusal only changes what is said.
    storeRefused = error instanceof SignInFailure && error.reason === "secure-store";
    console.warn("Sign-out did not complete", error);
  }
  if (!(await discardIfGone(adapter, account))) return "still-stored";
  return storeRefused ? "copy-pending" : "removed";
}

type Removal = { phase: "busy" | "failed"; label: string };

export interface AccountRemovals {
  phaseOf(id: string): Removal["phase"] | null;
  /** Signs the account out after the person confirmed; ignored while its removal runs. */
  remove(account: SignedInAccount, label: string): void;
  /** The id of the account's button, so focus can return to it after a reload. */
  buttonId(id: string): string;
  /** The last removal's outcome, for the card's live region. */
  said: string;
}

/**
 * Removals of excluded accounts, kept by account id above the rows. A removal's success
 * reloads the list, which unmounts every row for a moment; another removal still running
 * keeps its busy state and its result, and its button cannot send a second sign-out.
 * After a success, focus that was on the removed account's button (or lost) moves to
 * `heading`; after a failure, focus that was lost returns to the account's button.
 */
export function useAccountRemovals({
  adapter,
  accounts,
  reload,
  heading,
}: {
  adapter: SignInAdapter | null;
  accounts: readonly SignedInAccount[] | null;
  reload(): void;
  heading: RefObject<HTMLElement | null>;
}): AccountRemovals {
  const t = useT(loginMessages);
  const store = useStoreName();
  const [removals, setRemovals] = useState<ReadonlyMap<string, Removal>>(new Map());
  const [said, setSaid] = useState("");
  const running = useRef(new Set<string>());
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

  // A focus request waits for its target: a row being reloaded is not there yet.
  useEffect(() => {
    const want = wantFocus.current;
    if (!want) return;
    const target = "heading" in want ? heading.current : document.getElementById(buttonId(want.id));
    if (!target?.isConnected) return;
    wantFocus.current = null;
    target.focus();
  });

  // A failure stays said while the account is still stored; once a loaded list no longer has
  // it, there is nothing left to retry.
  useEffect(() => {
    if (!accounts) return;
    setRemovals((now) => {
      const kept = [...now].filter(([id, r]) => r.phase === "busy" || accounts.some((a) => a.id === id));
      return kept.length === now.size ? now : new Map(kept);
    });
  }, [accounts]);

  const set = (id: string, removal: Removal | null) =>
    setRemovals((now) => {
      const next = new Map(now);
      if (removal) next.set(id, removal);
      else next.delete(id);
      return next;
    });

  const remove = (account: SignedInAccount, label: string) => {
    if (!adapter || running.current.has(account.id)) return;
    running.current.add(account.id);
    set(account.id, { phase: "busy", label });
    void removeStoredAccount(adapter, account).then((outcome) => {
      running.current.delete(account.id);
      if (!mounted.current) return;
      const active = document.activeElement;
      const lost = !active || active === document.body || !active.isConnected;
      if (outcome === "still-stored") {
        set(account.id, { phase: "failed", label });
        if (lost) wantFocus.current = { id: account.id };
        return;
      }
      set(account.id, null);
      setSaid(outcome === "removed" ? t("removedExcluded", { account: label }) : t("removedExcludedPending", { account: label, store }));
      if (lost || active?.id === buttonId(account.id)) wantFocus.current = { heading: true };
      reload();
    });
  };

  return { phaseOf: (id) => removals.get(id)?.phase ?? null, remove, buttonId, said };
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
  const [confirming, setConfirming] = useState(false);
  const cancel = useCallback(() => setConfirming(false), []);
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
          setConfirming(true);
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
        open={confirming}
        onCancel={cancel}
        onConfirm={() => {
          setConfirming(false);
          removals.remove(account, label);
        }}
      >
        {t("removeExcludedBody")}
      </SignOutConfirm>
    </>
  );
}
