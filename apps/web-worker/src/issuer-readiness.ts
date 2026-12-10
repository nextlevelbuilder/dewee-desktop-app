/**
 * Whether the issuer can take a browser sign-in now, checked before `/bff/auth/login` sends
 * anyone there. The check is the client contract's own discovery read, the one the desktop
 * app makes too: `GET /api/client/v1/me` without a token answers `401 unauthenticated` on a
 * server that offers the client API. Anything else (no answer, a timeout, 404 for a server
 * without it, 5xx, a redirect, any other answer) means it cannot.
 *
 * The check carries no credential (no token, no client secret, no cookie), never follows a
 * redirect, and ends within `READINESS_TIMEOUT_MS`, body included, so a slow issuer cannot
 * hold a sign-in open. It never throws.
 *
 * Ready only means the client API is mounted there: not that it is the intended deployment,
 * that this client's redirect URI is registered, or that the client secret is right.
 */
import { CLIENT_API, errorCode, readJson } from "./oauth";

export const READINESS_TIMEOUT_MS = 3_000;
/** How long this isolate keeps a ready answer, so sign-in traffic does not become probe traffic. */
export const READY_TTL_MS = 60_000;

/** `code` is a fixed word or `http_<status>`: never upstream text. */
export type Readiness = { ready: true } | { ready: false; code: string };

export async function probeIssuer(issuer: string, doFetch: typeof fetch): Promise<Readiness> {
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), READINESS_TIMEOUT_MS);
  try {
    const res = await doFetch(new URL(`${CLIENT_API}/me`, issuer).toString(), {
      method: "GET",
      headers: { accept: "application/json" },
      redirect: "manual",
      signal: deadline.signal,
    });
    if (res.status !== 401) {
      void res.body?.cancel().catch(() => undefined);
      return { ready: false, code: `http_${res.status}` };
    }
    // The body read is bounded by the same deadline; a read cut short reads as no body.
    if (errorCode(await readJson(res)) === "unauthenticated") return { ready: true };
    return { ready: false, code: deadline.signal.aborted ? "upstream_timeout" : "upstream_invalid" };
  } catch {
    return { ready: false, code: deadline.signal.aborted ? "upstream_timeout" : "upstream_unreachable" };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The isolate's memory of the last ready answer. Only a ready answer is kept, for
 * `READY_TTL_MS`; a failed check is not, so the next sign-in checks again and works as soon as
 * the issuer is back. Only settled answers are kept, never a check in flight: a Worker must
 * not share one request's I/O with another.
 */
export class IssuerReadiness {
  private readyUntil: { issuer: string; until: number } | null = null;

  async check(issuer: string, doFetch: typeof fetch, now: () => number): Promise<Readiness> {
    const kept = this.readyUntil;
    if (kept && kept.issuer === issuer && now() < kept.until) return { ready: true };
    const result = await probeIssuer(issuer, doFetch);
    this.readyUntil = result.ready ? { issuer, until: now() + READY_TTL_MS } : null;
    return result;
  }
}
