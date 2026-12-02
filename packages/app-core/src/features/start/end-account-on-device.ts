import { signOut } from "../../shell/session";
import { announceSignOut } from "../conversation/verified-key";
import type { SignedInAccount } from "./sign-in-flow";

/**
 * Ends `account`'s session on this device when the host learns it is over without this
 * window signing it out, such as a web tab whose account another tab of the browser signed
 * out and replaced. It runs the shell's session end (device control stopped, workspace data,
 * dock and status cleared, the shown identity reset) and then discards what this window
 * kept for the account (its unsent drafts), as a sign-out on purpose does. Nothing of the
 * account is kept for whoever uses the device next. The host stops rendering the app first.
 */
export function endAccountOnDevice(account: SignedInAccount): void {
  signOut();
  announceSignOut(account);
}
