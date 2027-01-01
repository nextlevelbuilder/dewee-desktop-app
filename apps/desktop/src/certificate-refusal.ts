import type { CertificateProblem, CertificateRefusal, CertificateWarning, SignInSession } from "@dewee/app-core";

function detailsOf(error: unknown): { certificate_changed?: unknown; certificate_untrusted?: unknown; status?: unknown } {
  const details = typeof error === "object" && error !== null ? (error as { details?: unknown }).details : undefined;
  return typeof details === "object" && details !== null ? details : {};
}

/** Why the host's failure says the certificate was refused, or null when it says no such thing. */
function problemOf(details: ReturnType<typeof detailsOf>): CertificateProblem | null {
  if (details.certificate_changed === true) return "changed";
  return details.certificate_untrusted === true ? "untrusted" : null;
}

/**
 * What the relay's answers say about the signed-in server's certificate. A refused request
 * raises the warning. It comes down when a request sent after the last refusal reaches the
 * server, with an answer or with the server's own error, so one already on its way cannot hide
 * it. The host alone decides what is trusted, and only the server's origin, which the session
 * already shows, is kept here.
 *
 * `probe` is a harmless request through the same relay, for `recheck`.
 */
export function createCertificateRefusal(session: () => SignInSession, probe: () => Promise<unknown>) {
  const listeners = new Set<() => void>();
  let warning: CertificateWarning | null = null;
  let sent = 0;
  let refusedUpTo = 0;
  /** Requests numbered up to here were sent under a requirement or an account that is gone. */
  let staleUpTo = 0;
  const set = (next: CertificateWarning | null) => {
    if (next?.origin === warning?.origin && next?.problem === warning?.problem) return;
    warning = next;
    for (const listener of [...listeners]) listener();
  };
  const accountOf = (current: SignInSession) => (current.status === "signed-in" ? current.account : null);
  const expire = () => {
    staleUpTo = sent;
  };
  const refusal: CertificateRefusal = {
    get: () => warning,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    forget(origin) {
      if (accountOf(session())?.origin !== origin) return;
      expire();
      set(null);
    },
    recheck() {
      // Its answer or failure is followed like any other request's.
      if (warning) void probe().catch(() => undefined);
    },
  };
  return {
    ...refusal,
    /** The account is changing: what was sent until now no longer counts. Before the new one's first request. */
    expire,
    /** The account changed: what was said of the previous one's server no longer shows. */
    clear: () => set(null),
    /** Follows one request to the server; its answer or failure passes through unchanged. */
    follow<T>(request: Promise<T>): Promise<T> {
      const turn = ++sent;
      const account = accountOf(session());
      const current = () => turn > staleUpTo && account !== null && accountOf(session())?.id === account.id;
      const reached = () => {
        if (turn > refusedUpTo && current()) set(null);
      };
      return request.then(
        (answer) => {
          reached();
          return answer;
        },
        (error: unknown) => {
          const details = detailsOf(error);
          const problem = problemOf(details);
          if (problem && account?.origin && current()) {
            refusedUpTo = sent;
            set({ origin: account.origin, problem });
          } else if (typeof details.status === "number") {
            reached();
          }
          throw error;
        },
      );
    },
  };
}
