/** The issuer's server check, read at sign-in, after a token refresh and for a reconnect link. */
import { CLIENT_API, readJson } from "./oauth";

/** How long the server check may take, body included. */
const META_TIMEOUT_MS = 5_000;

/**
 * The issuer's server check (`GET /api/client/v1/meta`), read with no credential (no token, client
 * secret or cookie) and no redirect followed, within `META_TIMEOUT_MS` and `MAX_TOKEN_BODY`, under
 * the rule the desktop host applies (`Api::meta`). `{meta}`: a 200 JSON answer. `{meta: null}`: a
 * server without the check (a 200 that is not JSON, such as an older server's page, or any other
 * answer below 500 but 408 and 429), so it advertises no console origin. `null`: no usable answer
 * (no answer, a timeout, 408, 429, 5xx, or a JSON body that is empty, too large or cut off), an
 * unknown outcome. It never throws.
 */
export async function readMeta(issuer: string, doFetch: typeof fetch): Promise<{ meta: unknown } | null> {
  const deadline = AbortSignal.timeout(META_TIMEOUT_MS);
  try {
    const res = await doFetch(new URL(`${CLIENT_API}/meta`, issuer).toString(), {
      method: "GET",
      headers: { accept: "application/json" },
      redirect: "manual",
      signal: deadline,
    });
    const json = /^application\/json\b/i.test(res.headers.get("content-type") ?? "");
    if (res.status !== 200 || !json) {
      void res.body?.cancel().catch(() => undefined);
      return res.status >= 500 || res.status === 408 || res.status === 429 ? null : { meta: null };
    }
    const meta = await readJson(res);
    return meta === null ? null : { meta };
  } catch {
    return null;
  }
}
