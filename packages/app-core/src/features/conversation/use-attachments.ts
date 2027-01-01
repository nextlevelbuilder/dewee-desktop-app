import { isAbortError, MAX_MEDIA_BYTES, MAX_MEDIA_FILES, type MediaRef, mediaFileName, parseMediaRef, type Transport } from "@dewee/core";
import { useCallback, useEffect, useRef, useState } from "react";
import { clampRetryAfter } from "../../shell/app-status";
import { rememberLocalPreview } from "./local-image-previews";

/** Uploads running at once: the server takes 20 a minute per sign-in, so files go a couple at a time. */
export const PARALLEL_UPLOADS = 2;

/**
 * Why a file is not attached:
 * - too-large:    over 10 MB, never sent.
 * - empty:        no bytes, never sent.
 * - off:          attachments are not available for this sign-in or workspace now.
 * - refused:      the server would not take this file.
 * - type-refused: the server does not take this kind of file, or did not say why it refused it.
 * - type-mismatch: the file's contents do not match the type it claims.
 * - macro-content: the file holds macros, which the server does not take.
 * - text-encoding: a text file that is not UTF-8 (a legacy encoding or UTF-16).
 * - rate-limited: too many uploads for now; Retry queues it until `retryAt`.
 * - certificate:  the server's certificate no longer matches the one pinned for it; nothing
 *                 was sent, and Retry cannot help.
 * - failed:       no answer or a server failure; Retry sends it again.
 */
export type AttachmentProblem =
  | "too-large"
  | "empty"
  | "off"
  | "refused"
  | "type-refused"
  | "type-mismatch"
  | "macro-content"
  | "text-encoding"
  | "rate-limited"
  | "certificate"
  | "failed";

export interface Attachment {
  id: string;
  name: string;
  size: number;
  /** waiting: queued to upload; uploading: bytes leaving; finishing: all sent, the server is storing it. */
  state: "waiting" | "uploading" | "finishing" | "ready" | "failed";
  /** Bytes sent so far, while uploading. */
  sent: number;
  ref?: MediaRef;
  problem?: AttachmentProblem;
  /** When a rate-limited file may be sent again (epoch ms); a waiting file is held until then. */
  retryAt?: number;
}

const RETRYABLE: ReadonlySet<AttachmentProblem> = new Set(["rate-limited", "failed"]);

/** True when Retry can help the file. */
export const canRetry = (a: Attachment) => a.state === "failed" && !!a.problem && RETRYABLE.has(a.problem);

const OFF_CODES: ReadonlySet<string> = new Set([
  "NOT_FOUND",
  "NOT_IMPLEMENTED",
  "METHOD_NOT_FOUND",
  "PERMISSION_DENIED",
  "TENANT_ACCESS_REVOKED",
]);

function field(err: unknown, key: string): unknown {
  return typeof err === "object" && err !== null ? (err as Record<string, unknown>)[key] : undefined;
}

/**
 * Why the server refused a file's type, by the code it sends as `details.reason`. Any other
 * code, or none, is the plain "type-refused": the server's words are never shown.
 * Keep in step with `MEDIA_REFUSAL_REASONS` in the web client (apps/web/src/bff/bff-client.ts)
 * and the desktop host (apps/desktop/src-tauri/src/auth/api.rs), which pass on only these codes.
 */
const TYPE_REFUSALS: ReadonlyMap<string, TypeRefusal> = new Map<string, TypeRefusal>([
  ["type_not_allowed", "type-refused"],
  ["declared_type_mismatch", "type-mismatch"],
  ["content_mismatch", "type-mismatch"],
  ["macro_content", "macro-content"],
  ["text_encoding_unsupported", "text-encoding"],
]);

/** A file problem the server gives for a refused file type, by its reason code. */
export type TypeRefusal = "type-refused" | "type-mismatch" | "macro-content" | "text-encoding";

/**
 * Why the server refused a file's type (`media_type_refused`), from an upload or from a chat
 * turn that names files; undefined for any other failure. An unknown code, or none, is the
 * plain "type-refused".
 */
export function typeRefusal(err: unknown): TypeRefusal | undefined {
  const details = field(err, "details");
  const relayCode = field(details, "relayCode") ?? field(details, "relay_code");
  if (relayCode !== "media_type_refused") return undefined;
  const reason = field(details, "reason");
  return (typeof reason === "string" && TYPE_REFUSALS.get(reason)) || "type-refused";
}

/** What an upload's failure means for the person, and when to try again if the server said. */
export function uploadProblem(err: unknown): { problem: AttachmentProblem; retryAt?: number } {
  const code = field(err, "code");
  const details = field(err, "details");
  const relayCode = field(details, "relayCode") ?? field(details, "relay_code");
  const status = field(details, "status");
  if (code === "RATE_LIMITED") {
    const after = field(err, "retryAfterMs");
    return { problem: "rate-limited", retryAt: Date.now() + clampRetryAfter(typeof after === "number" ? after : undefined) };
  }
  if (code === "REQUEST_TOO_LARGE" || status === 413) return { problem: "too-large" };
  // A server without this code refuses the type as a plain refusal, explained as "refused".
  const refusal = typeRefusal(err);
  if (refusal) return { problem: refusal };
  if (
    field(details, "certificate_changed") === true ||
    field(details, "certificate_untrusted") === true ||
    field(details, "certificateChanged") === true
  )
    return { problem: "certificate" };
  if (relayCode === "client_unavailable" || relayCode === "client_api_unavailable" || (typeof code === "string" && OFF_CODES.has(code)))
    return { problem: "off" };
  if (code === "INVALID_REQUEST") return { problem: "refused" };
  return { problem: "failed" };
}

let counter = 0;
const newId = () => `f${Date.now().toString(36)}${(counter++).toString(36)}`;

/**
 * The files attached to one draft, uploaded as soon as they are added, a couple at a time.
 * Memory only: a new `resetKey` (another conversation, account or workspace) or leaving the
 * screen stops every upload and forgets every file, and nothing is ever written to storage.
 * A file stopped mid-way may still have been stored; its reference is then never used.
 */
export function useAttachments(transport: Transport, resetKey: string) {
  const [items, setItems] = useState<Attachment[]>([]);
  /** Files are not state: they are only read to upload (or upload again). */
  const files = useRef(new Map<string, File>());
  const running = useRef(new Map<string, AbortController>());
  const [tooMany, setTooMany] = useState(false);
  /** The files as last rendered, plus any added since. */
  const listed = useRef(items);
  listed.current = items;

  const patch = useCallback((id: string, next: Partial<Attachment>) => {
    setItems((list) => list.map((a) => (a.id === id ? { ...a, ...next } : a)));
  }, []);

  const stopAll = useCallback(() => {
    for (const c of running.current.values()) c.abort();
    running.current.clear();
    files.current.clear();
  }, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: a new key is exactly what drops the files
  useEffect(() => {
    setItems([]);
    setTooMany(false);
    return stopAll;
  }, [resetKey, stopAll]);

  const start = useCallback(
    (id: string) => {
      const file = files.current.get(id);
      if (!file || running.current.has(id)) return;
      const controller = new AbortController();
      running.current.set(id, controller);
      patch(id, { state: "uploading", sent: 0, problem: undefined, retryAt: undefined });
      // Every byte taken is not done: the server still stores the file. A send that starts
      // again (a refreshed sign-in, a short rate limit) counts from nothing, back to uploading.
      const onProgress = (sent: number, total: number) => {
        if (controller.signal.aborted) return;
        patch(id, { state: sent >= total ? "finishing" : "uploading", sent });
      };
      transport
        .request<unknown>("chat.media.upload", { file, fileName: mediaFileName(file.name) }, { signal: controller.signal, onProgress })
        .then(
          (answer) => {
            if (controller.signal.aborted) return;
            const ref = parseMediaRef({
              path: field(answer, "path"),
              filename: field(answer, "filename"),
              mime_type: field(answer, "mimeType"),
            });
            patch(id, ref ? { state: "ready", ref } : { state: "failed", problem: "failed" });
          },
          (err: unknown) => {
            if (controller.signal.aborted || isAbortError(err)) return;
            patch(id, { state: "failed", ...uploadProblem(err) });
          },
        )
        .finally(() => {
          if (running.current.get(id) === controller) running.current.delete(id);
        });
    },
    [transport, patch],
  );

  // Starts waiting files while fewer than `PARALLEL_UPLOADS` run. A file held for a rate
  // limit's wait starts once it is over: a timer wakes the queue then.
  const [wake, setWake] = useState(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: `wake` re-runs the queue when a held file's wait ends
  useEffect(() => {
    const now = Date.now();
    let free = PARALLEL_UPLOADS - items.filter((a) => a.state === "uploading" || a.state === "finishing").length;
    let next = Number.POSITIVE_INFINITY;
    for (const a of items) {
      if (a.state !== "waiting") continue;
      if (a.retryAt !== undefined && a.retryAt > now) {
        next = Math.min(next, a.retryAt);
        continue;
      }
      if (free <= 0) break;
      start(a.id);
      free--;
    }
    if (next === Number.POSITIVE_INFINITY) return;
    const timer = setTimeout(() => setWake((n) => n + 1), next - now);
    return () => clearTimeout(timer);
  }, [items, start, wake]);

  /** Attaches `added`: files past the limit of one message are not added, and say so. */
  const add = useCallback((added: readonly File[]) => {
    if (!added.length) return;
    const room = Math.max(0, MAX_MEDIA_FILES - listed.current.length);
    setTooMany(added.length > room);
    const next = added.slice(0, room).map((file): Attachment => {
      const id = newId();
      const base = { id, name: file.name || "file", size: file.size, sent: 0 };
      if (file.size === 0) return { ...base, state: "failed", problem: "empty" };
      if (file.size > MAX_MEDIA_BYTES) return { ...base, state: "failed", problem: "too-large" };
      files.current.set(id, file);
      return { ...base, state: "waiting" };
    });
    // Counted at once, so two adds before the next render still respect the limit.
    listed.current = [...listed.current, ...next];
    setItems((list) => [...list, ...next]);
  }, []);

  /** Removes a file, stopping its upload. */
  const remove = useCallback((id: string) => {
    running.current.get(id)?.abort();
    running.current.delete(id);
    files.current.delete(id);
    setTooMany(false);
    setItems((list) => list.filter((a) => a.id !== id));
  }, []);

  /**
   * Sends a failed file again. Pressed before a rate limit's wait is over, the file waits
   * in the queue until then (`retryAt` kept) instead of doing nothing.
   */
  const retry = useCallback((id: string) => {
    setItems((list) =>
      list.map((a) => (a.id === id && canRetry(a) && files.current.has(id) ? { ...a, state: "waiting", problem: undefined, sent: 0 } : a)),
    );
  }, []);

  /** Forgets every file once the message that names them was handed over. */
  const clear = useCallback(() => {
    stopAll();
    setTooMany(false);
    setItems([]);
  }, [stopAll]);

  const ready = items.flatMap((a) => (a.state === "ready" && a.ref ? [a.ref] : []));
  const busy = items.some((a) => a.state === "waiting" || a.state === "uploading" || a.state === "finishing");
  const failed = items.some((a) => a.state === "failed");
  /**
   * Keeps the images of the files about to be sent, for their message's preview, under the
   * verified key `owner` (sign-out discards it). Called only at send, so a removed or unsent
   * file is never kept.
   */
  const rememberSent = useCallback((owner: string | null) => {
    for (const a of listed.current) {
      const file = files.current.get(a.id);
      if (a.state === "ready" && a.ref && file) rememberLocalPreview(owner, a.ref.path, file);
    }
  }, []);

  /** The bytes of an attached file still held here, for its preview before sending. */
  const fileOf = useCallback((id: string): File | undefined => files.current.get(id), []);

  return { items, ready, busy, failed, tooMany, add, remove, retry, clear, rememberSent, fileOf };
}
