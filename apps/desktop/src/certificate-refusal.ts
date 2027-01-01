import type { CertificateRefusal, SignInSession } from "@dewee/app-core";

/** Whether the host's failure says the server's pinned authority refused the request. */
function refusedByPin(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const details = (error as { details?: unknown }).details;
  return typeof details === "object" && details !== null && (details as { certificate_changed?: unknown }).certificate_changed === true;
}

/**
 * What the relay's answers say about the signed-in server's certificate. A refused request
 * raises it; only an answer to a request sent after the last refusal takes it down, so one
 * that was already on its way cannot hide it. The host alone decides what is trusted, and
 * only the server's origin, which the session already shows, is kept here.
 */
export function createCertificateRefusal(session: () => SignInSession) {
  const listeners = new Set<() => void>();
  let origin: string | null = null;
  let sent = 0;
  let refusedUpTo = 0;
  const set = (next: string | null) => {
    if (next === origin) return;
    origin = next;
    for (const listener of [...listeners]) listener();
  };
  const accountOf = (current: SignInSession) => (current.status === "signed-in" ? current.account : null);
  const refusal: CertificateRefusal = {
    get: () => origin,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    forget(removed) {
      if (removed === origin) set(null);
    },
  };
  return {
    ...refusal,
    /** The account changed: what was said of the previous one's server no longer shows. */
    clear: () => set(null),
    /** Follows one request to the server; its answer or failure passes through unchanged. */
    follow<T>(request: Promise<T>): Promise<T> {
      const turn = ++sent;
      const account = accountOf(session());
      const current = () => account !== null && accountOf(session())?.id === account.id;
      return request.then(
        (answer) => {
          if (turn > refusedUpTo && current()) set(null);
          return answer;
        },
        (error: unknown) => {
          if (refusedByPin(error) && current()) {
            refusedUpTo = sent;
            set(account?.origin ?? null);
          }
          throw error;
        },
      );
    },
  };
}
