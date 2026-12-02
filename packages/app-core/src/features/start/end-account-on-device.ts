import { signOut } from "../../shell/session";
import { announceSignOut } from "../conversation/verified-key";
import type { SignedInAccount } from "./sign-in-flow";

/**
 * Ends `account`'s session on this device when the host learns it is over without this
 * window signing it out, such as a web tab whose account another tab of the browser signed
 * out and replaced. It runs the shell's session end (device control stopped, the workspace
 * list, dock and status cleared, the shown identity reset) and then discards what this window
 * kept for the account (unsent drafts, unsettled messages), as a sign-out on purpose does.
 *
 * The host stops rendering the app first. The account's server data (the query cache) goes
 * with it: the cache lives in the app's runtime, and once the app is unmounted the shell's
 * session end has no cache left to clear. A host that keeps a query cache outside the app it
 * unmounts must clear that cache itself.
 */
export function endAccountOnDevice(account: SignedInAccount): void {
  signOut();
  announceSignOut(account);
}
