import type { BridgeTransport } from "./bridge";

/**
 * Desktop only: the separate mini-app view window (#158). A view's content policy cannot
 * govern WebRTC, preconnect or the connection a refused navigation opens, and WebView2
 * can close those only for a whole browser environment, so on desktop no view renders in
 * the app's own window. The native host opens one view window with its own environment
 * behind a deny-all egress proxy, proves that isolation before each view, and frames the
 * shared sandbox proxy there. The panel drives it through this host.
 */
export interface AppViewWindowHost {
  /** Opens the window for a new view, replacing any other; resolves with the mount's generation. */
  open(title: string): Promise<number>;
  /** Sends one message to the proxy of mount `generation`. */
  post(generation: number, message: unknown): Promise<void>;
  /** Brings the window of mount `generation` forward. */
  focus(generation: number): Promise<void>;
  /** Closes the window if it still holds mount `generation`. */
  close(generation: number): Promise<void>;
  /** Every notice from the host; resolves with the function that stops listening. */
  listen(handler: (notice: AppViewNotice) => void): Promise<() => void>;
}

/**
 * What the host tells the panel about one mount:
 * - `ready`: the isolation check passed and the proxy is framed;
 * - `message`: a message from the proxy, relayed by the window's trusted page;
 * - `navigated`: the proxy frame holds another document;
 * - `closed`: the window went away (closed by the user or the host);
 * - `refused`: the isolation check failed and the window was closed.
 */
export type AppViewNotice =
  | { generation: number; kind: "ready" | "navigated" | "closed" | "refused"; data?: unknown }
  | { generation: number; kind: "message"; data: unknown };

const KINDS = new Set(["ready", "message", "navigated", "closed", "refused"]);

/** A host notice, or null when the payload is not one. */
export function parseAppViewNotice(value: unknown): AppViewNotice | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  if (typeof v.generation !== "number" || !Number.isSafeInteger(v.generation) || v.generation < 1) return null;
  if (typeof v.kind !== "string" || !KINDS.has(v.kind)) return null;
  return { generation: v.generation, kind: v.kind, data: v.data } as AppViewNotice;
}

/**
 * The bridge's transport to the proxy of mount `generation`: messages go out through the
 * host, and only the host's `message` notices for this generation come in. The window's
 * trusted page already took them only from the proxy frame's own window at the sandbox
 * origin, and the host only from that page, so they count as from the proxy.
 */
export function viewWindowTransport(
  host: AppViewWindowHost,
  generation: number,
  subscribe: (handler: (notice: AppViewNotice) => void) => () => void,
  onPostFailed?: () => void,
): BridgeTransport {
  return {
    post(data) {
      host.post(generation, data).catch(() => onPostFailed?.());
    },
    listen(handler) {
      return subscribe((notice) => {
        if (notice.generation === generation && notice.kind === "message") handler(notice.data, "proxy");
      });
    },
  };
}
