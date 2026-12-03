import { Button } from "@dewee/ui";
import { useCallback, useEffect, useRef, useState } from "react";
import { SignOutConfirm } from "../../features/conversation/sign-out-confirm";
import { announceSignOut, SIGN_OUT_CHECK_MS } from "../../features/conversation/verified-key";
import { type SignInAdapter, useSignInAdapter } from "../../features/start/sign-in-adapter";
import type { SignedInAccount } from "../../features/start/sign-in-flow";
import { useT } from "../../runtime";
import { loginMessages } from "./messages";

/**
 * Signs `account` out and resolves whether it is gone from the accounts stored here. It is
 * not the active account, so no session change can prove it: only the stored list can. Only
 * then is what this device kept for it discarded.
 */
export async function removeStoredAccount(adapter: SignInAdapter, account: SignedInAccount): Promise<boolean> {
  try {
    await adapter.signOut(account.id, new AbortController().signal);
  } catch (error) {
    // The stored list below is the outcome.
    console.warn("Sign-out did not complete", error);
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const stored = await Promise.race([
      adapter.listAccounts(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("timed out")), SIGN_OUT_CHECK_MS);
      }),
    ]);
    if (stored.some((a) => a.id === account.id)) return false;
  } catch (error) {
    console.warn("Couldn't confirm the sign-out: the stored accounts did not load", error);
    return false;
  } finally {
    clearTimeout(timer);
  }
  await announceSignOut(account);
  return true;
}

/**
 * Signs out a stored account whose server the organization does not allow on this device,
 * so its sign-in does not stay in the secure store for as long as the lock holds. The host
 * revokes it on the server when it can, and always deletes the device's copy; what this
 * device kept for the account goes with it. `onRemoved` reloads the list.
 */
export function RemoveExcludedAccount({
  account,
  label,
  disabled,
  onRemoved,
}: {
  account: SignedInAccount;
  /** The account as the list names it. */
  label: string;
  disabled: boolean;
  onRemoved(): void;
}) {
  const t = useT(loginMessages);
  const { adapter } = useSignInAdapter();
  const [confirming, setConfirming] = useState(false);
  const [phase, setPhase] = useState<"idle" | "busy" | "failed">("idle");
  const mounted = useRef(true);
  const cancel = useCallback(() => setConfirming(false), []);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  if (!adapter) return null;

  const remove = async () => {
    setConfirming(false);
    setPhase("busy");
    const removed = await removeStoredAccount(adapter, account);
    if (!mounted.current) return;
    setPhase(removed ? "idle" : "failed");
    if (removed) onRemoved();
  };
  return (
    <>
      <Button
        small
        variant="danger"
        disabled={disabled || phase === "busy"}
        aria-label={t("removeExcludedFor", { account: label })}
        onClick={() => setConfirming(true)}
      >
        {phase === "busy" ? t("removingExcluded") : t("removeExcluded")}
      </Button>
      {phase === "failed" && (
        <div className="small" role="alert" style={{ color: "var(--danger)", flexBasis: "100%" }}>
          {t("removeExcludedFailed", { account: label })}
        </div>
      )}
      <SignOutConfirm account={account} open={confirming} onCancel={cancel} onConfirm={() => void remove()}>
        {t("removeExcludedBody")}
      </SignOutConfirm>
    </>
  );
}
