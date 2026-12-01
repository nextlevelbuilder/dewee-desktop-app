/**
 * Host side of the MCP Apps (io.modelcontextprotocol/ui, 2026-01-26) bridge for one
 * mini-app frame. The frame is a sandboxed, opaque-origin iframe; everything it sends
 * is untrusted data. The bridge answers only the methods this host implements, and it
 * never reaches the transport, the runtime or any native API: a method that is not in
 * the allowlist below gets "method not found", whatever it is called.
 */

export const MCP_APPS_PROTOCOL = "2026-01-26";

/** View-to-host requests this host answers. `tools/call`, `resources/read` and links have no authorized route yet. */
const REQUESTS = ["ui/initialize", "ping"] as const;
/** View-to-host notifications this host acts on. */
const NOTIFICATIONS = ["ui/notifications/initialized", "ui/notifications/size-changed"] as const;
/**
 * Host-to-view notifications callers may send once the view reports it is initialized.
 * Theme and language are sent once, in the handshake; a change applies from the next open.
 */
export type HostNotification = "ui/notifications/tool-result";

/** Every method the frame can reach. Exported so tests can prove nothing else is. */
export const VIEW_METHODS: readonly string[] = [...REQUESTS, ...NOTIFICATIONS];

/** Only what the view needs to render: nothing that identifies the user, workspace or device. */
export interface HostContext {
  theme: "light" | "dark";
  locale: string;
  displayMode: "inline";
  availableDisplayModes: ["inline"];
}

export type Violation = "source" | "origin" | "size" | "rate" | "malformed" | "unknown-method" | "early";

export interface BridgeOptions {
  /** The window that receives the frame's messages (the host page). */
  host: Window;
  /** The frame's own window, or null once it is gone. Messages from any other window are ignored. */
  frame(): Window | null;
  hostContext(): HostContext;
  onInitialized?(): void;
  onSizeChanged?(height: number): void;
  /** The view did not finish the handshake in time. */
  onTimeout?(): void;
  /** A message was refused; for tests and bounded diagnostics, never shown to the view. */
  onViolation?(kind: Violation): void;
  initTimeoutMs?: number;
  maxMessageChars?: number;
  /** At most this many messages per second; the rest are dropped. */
  maxPerSecond?: number;
  now?(): number;
}

export interface AppBridge {
  readonly initialized: boolean;
  readonly disposed: boolean;
  /** Sends a notification to the view. Returns false (and sends nothing) before `initialized` or after dispose. */
  notify(method: HostNotification, params: Record<string, unknown>): boolean;
  /**
   * Ends the session: tells an initialized view why (unless `tellView` is false, for a
   * frame now showing some other document), stops listening and cancels owned timers.
   * Idempotent. The host does not wait for the view's reply; nothing the view holds is durable.
   */
  dispose(reason: string, tellView?: boolean): void;
}

/** Bounds for a reported view height, in CSS pixels. */
export const MIN_HEIGHT = 120;
export const MAX_HEIGHT = 2000;

type Id = string | number;
type Message = { jsonrpc: "2.0"; id?: Id; method?: string; params?: unknown };

function isId(v: unknown): v is Id {
  return (typeof v === "string" && v.length <= 64) || (typeof v === "number" && Number.isSafeInteger(v));
}

function parse(data: unknown): Message | null {
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const m = data as Record<string, unknown>;
  if (m.jsonrpc !== "2.0") return null;
  if (m.id !== undefined && !isId(m.id)) return null;
  if (m.method !== undefined && (typeof m.method !== "string" || m.method.length > 128)) return null;
  return m as Message;
}

function size(data: unknown): number {
  try {
    return JSON.stringify(data)?.length ?? 0;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

export function createAppBridge(options: BridgeOptions): AppBridge {
  const { host, frame, hostContext, initTimeoutMs = 10_000, maxMessageChars = 64_000, maxPerSecond = 60, now = () => Date.now() } = options;
  let answeredInitialize = false;
  let initialized = false;
  let disposed = false;
  let windowStart = now();
  let windowCount = 0;

  const post = (message: Record<string, unknown>) => {
    // An opaque-origin frame cannot be addressed by origin; the target is its own window.
    frame()?.postMessage({ jsonrpc: "2.0", ...message }, "*");
  };
  const refuse = (kind: Violation) => options.onViolation?.(kind);

  const timer = setTimeout(() => {
    if (!initialized && !disposed) options.onTimeout?.();
  }, initTimeoutMs);

  function onMessage(event: MessageEvent) {
    if (disposed) return;
    const view = frame();
    if (!view || event.source !== view) return refuse("source");
    if (event.origin !== "null") return refuse("origin");
    const t = now();
    if (t - windowStart >= 1000) {
      windowStart = t;
      windowCount = 0;
    }
    windowCount += 1;
    if (windowCount > maxPerSecond) return refuse("rate");
    if (size(event.data) > maxMessageChars) return refuse("size");
    const message = parse(event.data);
    if (!message) return refuse("malformed");
    // A reply from the view (to teardown) needs no handling.
    if (message.method === undefined) return;
    const { id, method } = message;

    if (id !== undefined) {
      switch (method) {
        case "ui/initialize":
          answeredInitialize = true;
          return post({
            id,
            result: {
              protocolVersion: MCP_APPS_PROTOCOL,
              hostInfo: { name: "Dewee", version: "1" },
              // Nothing is advertised that this host does not do: no server tools, resources or links.
              hostCapabilities: {},
              hostContext: hostContext(),
            },
          });
        case "ping":
          return post({ id, result: {} });
        default:
          refuse("unknown-method");
          return post({ id, error: { code: -32601, message: "Method not found" } });
      }
    }

    switch (method) {
      case "ui/notifications/initialized":
        if (!answeredInitialize) return refuse("early");
        if (!initialized) {
          initialized = true;
          clearTimeout(timer);
          options.onInitialized?.();
        }
        return;
      case "ui/notifications/size-changed": {
        const height = (message.params as { height?: unknown } | undefined)?.height;
        if (typeof height !== "number" || !Number.isFinite(height)) return refuse("malformed");
        options.onSizeChanged?.(Math.min(MAX_HEIGHT, Math.max(MIN_HEIGHT, Math.round(height))));
        return;
      }
      default:
        return refuse("unknown-method");
    }
  }

  host.addEventListener("message", onMessage);

  return {
    get initialized() {
      return initialized;
    },
    get disposed() {
      return disposed;
    },
    notify(method, params) {
      // The spec forbids sending anything to the view before it says it is initialized.
      if (disposed || !initialized) return false;
      post({ method, params });
      return true;
    },
    dispose(reason, tellView = true) {
      if (disposed) return;
      if (initialized && tellView) post({ id: "teardown", method: "ui/resource-teardown", params: { reason } });
      disposed = true;
      clearTimeout(timer);
      host.removeEventListener("message", onMessage);
    },
  };
}
