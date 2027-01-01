/**
 * Server certificates as the desktop host handles them (`server_trust_*`). The app only
 * lists pinned servers and asks: the host draws every certificate window natively and only
 * the person's answer there pins or removes anything. Web and PWA have none; the browser
 * decides which certificates it trusts.
 */

export interface TrustedServer {
  origin: string;
  host: string;
  source: "organization" | "person";
  /** Whether the pin is applied to connections now. */
  applied: boolean;
  /** The pinned authority's name, when the host kept it. */
  subject: string | null;
  pinnedAt: number | null;
}

export interface TrustList {
  /** Whether the person may pin a server with this version and this policy. */
  available: boolean;
  servers: readonly TrustedServer[];
  /** Origins that have certificate pinning turned off, so the person cannot pin them. */
  off: readonly string[];
}

export type TrustOutcome = "closed" | "pinned" | "removed" | "already-open";

/**
 * Why the host refused the signed-in pinned server's certificate. `changed`: it no longer runs
 * through the required authority. `untrusted`: this computer does not trust it.
 */
export type CertificateProblem = "changed" | "untrusted";

export interface CertificateWarning {
  origin: string;
  problem: CertificateProblem;
}

/** The signed-in server whose certificate refused a request, as long as that stands. */
export interface CertificateRefusal {
  /** The same object until it changes (a `useSyncExternalStore` snapshot), or null. */
  get(): CertificateWarning | null;
  subscribe(listener: () => void): () => void;
  /** Drops it once the requirement on `origin` is gone; what was already sent no longer counts. */
  forget(origin: string): void;
  /** While a warning stands, asks the server again so that a fixed certificate takes it down. */
  recheck(): void;
}

export interface ServerTrustHost {
  /** Unset for a host that cannot tell a refused certificate apart. */
  readonly refusal?: CertificateRefusal;
  list(): Promise<TrustList>;
  /** Opens the native window for what the server presents now. */
  review(origin: string): Promise<TrustOutcome>;
  /** Asks in a native window before removing the person's pin. */
  remove(origin: string): Promise<TrustOutcome>;
}

export const SERVER_TRUST_QUERY = ["server-trust"] as const;

const OUTCOMES: ReadonlySet<string> = new Set<TrustOutcome>(["closed", "pinned", "removed", "already-open"]);

export function parseTrustOutcome(value: unknown): TrustOutcome | null {
  return typeof value === "string" && OUTCOMES.has(value) ? (value as TrustOutcome) : null;
}

function trustedServer(value: unknown): TrustedServer | null {
  if (typeof value !== "object" || value === null) return null;
  const { origin, host, source, applied, subject, pinnedAt } = value as Record<string, unknown>;
  if (typeof origin !== "string" || typeof host !== "string" || typeof applied !== "boolean") return null;
  if (source !== "organization" && source !== "person") return null;
  if (subject !== null && typeof subject !== "string") return null;
  if (pinnedAt !== null && typeof pinnedAt !== "number") return null;
  return { origin, host, source, applied, subject, pinnedAt };
}

/** The host's list, or null when the answer is not one: never read as "nothing is pinned". */
export function parseTrustList(value: unknown): TrustList | null {
  if (typeof value !== "object" || value === null) return null;
  const { available, servers, off } = value as Record<string, unknown>;
  if (typeof available !== "boolean" || !Array.isArray(servers)) return null;
  if (!Array.isArray(off) || !off.every((o): o is string => typeof o === "string")) return null;
  const parsed = servers.map(trustedServer);
  return parsed.every((s): s is TrustedServer => s !== null) ? { available, servers: parsed, off } : null;
}
