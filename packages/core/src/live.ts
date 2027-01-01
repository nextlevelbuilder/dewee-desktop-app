import { isSessionKey } from "./session-key";

export type LiveMethod = "live.status" | "live.start" | "live.stop";
export type LiveStart = { agent_id: string; session_key: string; consent: true; processor: "gemini-live" };
/** A single use in memory. Never log, persist, cache or attach this to a message. */
export type LiveGrant = { session_id: string; url: string; token: string; expires_at: number; join_expires_at: number };
const id = (value: unknown): value is string =>
  typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
const record = (raw: unknown): raw is Record<string, unknown> => !!raw && typeof raw === "object" && !Array.isArray(raw);

export function liveBody(method: LiveMethod, raw: unknown): Record<string, unknown> | null {
  if (!record(raw)) return null;
  const count = Object.keys(raw).length;
  if (method === "live.status") return count === 0 ? {} : null;
  if (method === "live.stop") return count === 1 && id(raw.session_id) ? { session_id: raw.session_id } : null;
  if (
    method !== "live.start" ||
    count !== 4 ||
    raw.consent !== true ||
    raw.processor !== "gemini-live" ||
    typeof raw.agent_id !== "string" ||
    !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(raw.agent_id) ||
    !isSessionKey(raw.session_key)
  )
    return null;
  return { agent_id: raw.agent_id, session_key: raw.session_key, consent: true, processor: "gemini-live" } satisfies LiveStart;
}

/** Trust only project hosts. A grant authorizes a connection, never a different endpoint. */
export function parseLiveResponse(method: LiveMethod, raw: unknown, now = Math.floor(Date.now() / 1000)) {
  if (record(raw)) {
    if (method === "live.status" && typeof raw.enabled === "boolean") return { enabled: raw.enabled };
    if (method === "live.stop" && raw.stopped === true) return { stopped: true };
    const { session_id, url, token, expires_at, join_expires_at } = raw;
    if (
      method === "live.start" &&
      id(session_id) &&
      typeof url === "string" &&
      /^wss:\/\/[a-z0-9][a-z0-9-]{0,62}\.livekit\.cloud$/.test(url) &&
      typeof token === "string" &&
      token.length <= 8192 &&
      /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token) &&
      typeof expires_at === "number" &&
      Number.isSafeInteger(expires_at) &&
      expires_at <= now + 305 &&
      typeof join_expires_at === "number" &&
      Number.isSafeInteger(join_expires_at) &&
      join_expires_at > now &&
      join_expires_at <= now + 65 &&
      join_expires_at <= expires_at
    ) {
      return { session_id, url, token, expires_at, join_expires_at } satisfies LiveGrant;
    }
  }
  throw new Error("Invalid live session response.");
}
