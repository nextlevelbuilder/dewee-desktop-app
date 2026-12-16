/**
 * Host side of the MCP Apps (io.modelcontextprotocol/ui, 2026-01-26) bridge for one
 * mini-app frame. The frame holds the sandbox proxy (`contracts/app-view/`), served from
 * a separate origin; the proxy renders the view in an opaque-origin frame of its own and
 * relays its messages. Everything the frame sends is untrusted data. The bridge answers
 * only the methods this host implements, and it never reaches the transport, the runtime
 * or any native API: a method that is not in the allowlist below gets "method not found",
 * whatever it is called.
 *
 * The bridge is bound to one proxy document: it mints a session value when that document
 * reports ready, sends it there once with the view, and refuses every message that does
 * not carry it. A second "ready" from the frame is a new document, and ends the session.
 *
 * The proxy is reached through a `BridgeTransport`: a frame in this page (`frameTransport`,
 * the web host), or the desktop's separate mini-app view window, whose trusted top
 * document frames the proxy and relays its messages through the native host (#158).
 */

import { SANDBOX_PROXY_READY, SANDBOX_RESOURCE_READY } from "@dewee/core";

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

export type Violation = "source" | "origin" | "session" | "size" | "rate" | "malformed" | "unknown-method" | "early";

/**
 * How a bridge reaches its proxy. `listen` hands over every message the transport hears,
 * with where it came from: only `"proxy"` (the proxy document's own window, at the sandbox
 * origin) is taken; anything else is refused as that violation.
 */
export interface BridgeTransport {
  /** Sends one message to the proxy; dropped if it is gone or holds another document. */
  post(data: unknown): void;
  /** Starts listening; returns the function that stops it. */
  listen(handler: (data: unknown, from: "proxy" | "source" | "origin") => void): () => void;
}

/**
 * A proxy in a frame of this page: messages are taken only from the frame's own window at
 * the exact sandbox `origin`, and posted to that origin alone.
 */
export function frameTransport(host: Window, frame: () => Window | null, origin: string): BridgeTransport {
  return {
    // Addressed by exact origin: if the frame now holds anything else, the browser drops it.
    post: (data) => frame()?.postMessage(data, origin),
    listen(handler) {
      const onMessage = (event: MessageEvent) => {
        const proxy = frame();
        if (!proxy || event.source !== proxy) return handler(event.data, "source");
        if (event.origin !== origin) return handler(event.data, "origin");
        handler(event.data, "proxy");
      };
      host.addEventListener("message", onMessage);
      return () => host.removeEventListener("message", onMessage);
    },
  };
}

/** The proxy in a frame of this page. */
interface FrameEndpoint {
  /** The window that receives the frame's messages (the host page). */
  host: Window;
  /** The proxy frame's own window, or null once it is gone. Messages from any other window are ignored. */
  frame(): Window | null;
  /** The sandbox origin that serves the proxy, compared as an exact string. */
  origin: string;
  transport?: never;
}

/** The proxy behind another transport (the desktop's view window). */
interface TransportEndpoint {
  transport: BridgeTransport;
  host?: never;
  frame?: never;
  origin?: never;
}

export type BridgeOptions = BridgeCommonOptions & (FrameEndpoint | TransportEndpoint);

export interface BridgeCommonOptions {
  /** The view document and its frame title, sent once to the proxy that reports ready. */
  view: { html: string; title: string };
  hostContext(): HostContext;
  onInitialized?(): void;
  onSizeChanged?(height: number): void;
  /** The view did not finish the handshake in time. */
  onTimeout?(): void;
  /** The frame holds a document other than the one this session was opened with. */
  onNavigated?(): void;
  /**
   * A message was refused; for bounded diagnostics, never shown to the view. `method` is
   * the refused method's name when the message got far enough to have one; payloads are
   * never passed on.
   */
  onViolation?(kind: Violation, method?: string): void;
  initTimeoutMs?: number;
  maxMessageChars?: number;
  /** At most this many messages per second; the rest are dropped. */
  maxPerSecond?: number;
  now?(): number;
  /** A fresh session value; 32 random bytes, base64url, by default. */
  mintSession?(): string;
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

function isProxyReady(data: unknown): boolean {
  const m = parse(data);
  return m !== null && m.id === undefined && m.method === SANDBOX_PROXY_READY;
}

/** 32 random bytes, base64url without padding (43 characters). */
export function mintSession(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  let text = "";
  for (const b of bytes) text += String.fromCharCode(b);
  return btoa(text).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

const MAX_DEPTH = 8;

/**
 * A cheap, bounded check of a message before anything reads it: string lengths and
 * binary byte lengths are added as they are met, and the walk stops as soon as `budget`
 * is passed, so nothing is serialised. Anything that is not plain JSON-like data (a Blob,
 * Map, Date, class instance, or nesting deeper than eight levels) is malformed.
 */
function screenMessage(data: unknown, budget: number): "size" | "malformed" | null {
  let total = 0;
  const visit = (v: unknown, depth: number): "size" | "malformed" | null => {
    // Every value costs something, so a flood of empty strings or objects is bounded too.
    total += 1;
    if (v === null || v === undefined || typeof v === "boolean" || typeof v === "number") total += 8;
    else if (typeof v === "string") total += v.length;
    else if (v instanceof ArrayBuffer || ArrayBuffer.isView(v)) total += v.byteLength;
    else if (typeof v !== "object" || depth > MAX_DEPTH) return "malformed";
    else if (Array.isArray(v)) {
      total += 2;
      for (const item of v) {
        if (total > budget) return "size";
        const verdict = visit(item, depth + 1);
        if (verdict) return verdict;
      }
    } else {
      const proto = Object.getPrototypeOf(v);
      if (proto !== Object.prototype && proto !== null) return "malformed";
      for (const key in v) {
        total += key.length;
        if (total > budget) return "size";
        const verdict = visit((v as Record<string, unknown>)[key], depth + 1);
        if (verdict) return verdict;
      }
    }
    return total > budget ? "size" : null;
  };
  return visit(data, 0);
}

export function createAppBridge(options: BridgeOptions): AppBridge {
  const { hostContext, initTimeoutMs = 10_000, maxMessageChars = 64_000, maxPerSecond = 60, now = () => Date.now() } = options;
  // Set once, when the proxy document reports ready; the only proof a message comes from it.
  let session: string | null = null;
  let answeredInitialize = false;
  let initialized = false;
  let disposed = false;
  let windowStart = now();
  let windowCount = 0;
  const transport = options.transport ?? frameTransport(options.host, options.frame, options.origin);
  let stopListening: () => void = () => {};

  const send = (message: Record<string, unknown>) => {
    if (session === null) return;
    transport.post({ session, message: { jsonrpc: "2.0", ...message } });
  };
  const refuse = (kind: Violation, method?: string) => options.onViolation?.(kind, method);

  const timer = setTimeout(() => {
    if (!initialized && !disposed) options.onTimeout?.();
  }, initTimeoutMs);

  /** The frame holds another document: end the session without a word to it. */
  function navigated() {
    stop();
    options.onNavigated?.();
  }

  function onMessage(data: unknown, from: "proxy" | "source" | "origin") {
    if (disposed) return;
    if (from !== "proxy") return refuse(from);
    const t = now();
    if (t - windowStart >= 1000) {
      windowStart = t;
      windowCount = 0;
    }
    windowCount += 1;
    if (windowCount > maxPerSecond) return refuse("rate");
    const verdict = screenMessage(data, maxMessageChars);
    if (verdict) return refuse(verdict);

    if (isProxyReady(data)) {
      if (session !== null) return navigated();
      session = (options.mintSession ?? mintSession)();
      send({ method: SANDBOX_RESOURCE_READY, params: { html: options.view.html, title: options.view.title } });
      return;
    }
    if (session === null) return refuse("early");
    const envelope = data as Record<string, unknown> | null;
    if (!envelope || typeof envelope !== "object" || Array.isArray(envelope) || envelope.session !== session) return refuse("session");
    if (envelope.stopped === "navigated") return navigated();

    const message = parse(envelope.message);
    if (!message) return refuse("malformed");
    // A reply from the view (to teardown) needs no handling.
    if (message.method === undefined) return;
    const { id, method } = message;

    if (id !== undefined) {
      switch (method) {
        case "ui/initialize":
          answeredInitialize = true;
          return send({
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
          return send({ id, result: {} });
        default:
          refuse("unknown-method", method);
          return send({ id, error: { code: -32601, message: "Method not found" } });
      }
    }

    switch (method) {
      case "ui/notifications/initialized":
        if (!answeredInitialize) return refuse("early", method);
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
        return refuse("unknown-method", method);
    }
  }

  function stop() {
    disposed = true;
    clearTimeout(timer);
    stopListening();
  }

  stopListening = transport.listen(onMessage);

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
      send({ method, params });
      return true;
    },
    dispose(reason, tellView = true) {
      if (disposed) return;
      if (initialized && tellView) send({ id: "teardown", method: "ui/resource-teardown", params: { reason } });
      stop();
    },
  };
}
