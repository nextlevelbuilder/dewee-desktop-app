import { DEMO_USER, DEMO_WORKSPACE } from "./sample-data";
import { type ServerInfo, type SignedInAccount, SignInFailure } from "./sign-in-flow";
import type { SignInAdapter } from "./use-sign-in";

/**
 * Demo-only sign-in. It simulates discovery and the browser handoff with labelled
 * sample identities; no browser opens, nothing is sent and no credential exists.
 * Hosts ending in `.invalid` simulate an unreachable server.
 */

export const DEMO_ACCOUNTS: readonly SignedInAccount[] = [
  { id: "acc-cloud", user: DEMO_USER, workspace: DEMO_WORKSPACE, server: "cloud", where: "sg-1" },
  {
    id: "acc-self",
    user: { id: "demo-duy-minhan", name: "Duy" },
    workspace: { id: "demo-ws-minhan", name: "Công ty Minh An" },
    server: "self-hosted",
    where: "dewee.minhan.example",
  },
];

/** How long the demo waits before the simulated browser approval arrives. */
export const DEMO_APPROVAL_MS = 6000;
const LINK_LIFETIME_MS = 5 * 60_000;

function wait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new DOMException("Aborted", "AbortError"));
    const id = setTimeout(resolve, ms);
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(id);
        reject(new DOMException("Aborted", "AbortError"));
      },
      { once: true },
    );
  });
}

export const demoSignInAdapter: SignInAdapter = {
  async discover(origin, kind, signal) {
    await wait(600, signal);
    const host = new URL(origin).host;
    if (host.endsWith(".invalid")) throw new SignInFailure("unreachable");
    const info: ServerInfo = {
      origin,
      host,
      kind,
      version: "4.2",
      compatible: true,
      signInMethod: kind === "cloud" ? "Dewee account" : "Company SSO",
      privateCa: kind === "self-hosted",
      fingerprint: kind === "self-hosted" ? "SHA-256 0A:1B…E9" : undefined,
    };
    return info;
  },
  async begin(server, { signal, onWaiting }) {
    await wait(300, signal);
    onWaiting(Date.now() + LINK_LIFETIME_MS);
    await wait(DEMO_APPROVAL_MS, signal);
    const known = DEMO_ACCOUNTS.find((a) => a.server === server.kind && (a.server === "cloud" || a.where === server.host));
    return known ?? { id: `acc-${server.host}`, user: DEMO_USER, workspace: DEMO_WORKSPACE, server: server.kind, where: server.host };
  },
  async listAccounts() {
    return DEMO_ACCOUNTS;
  },
  async switchTo(id, signal) {
    await wait(400, signal);
    const account = DEMO_ACCOUNTS.find((a) => a.id === id);
    if (!account) throw new SignInFailure("failed");
    return account;
  },
};
