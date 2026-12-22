import { type FileOpenFailure, fileOpenFailure, MAX_IMAGE_BYTES, MAX_IMAGE_PIXELS, rasterImageSize, type Transport } from "@dewee/core";
import type { AgentFileScope } from "./markdown-text";
import { keepUntilSignOut } from "./verified-key";

/**
 * Reading the images agents delivered in a conversation (`chat.file.image`), and the few of them
 * kept in memory. The server counts every read against the same limit as a click on a file (60 a
 * minute) and records each one, so an image is asked for once while its conversation is open, not
 * each time its row scrolls back, and thumbnails never use more than half of that limit.
 */

/** Most images read at once. */
export const MAX_IMAGE_READS = 3;
/** Most image reads started in one minute: the rest of the server's limit stays for clicks. */
export const IMAGE_READS_PER_MINUTE = 30;
const MINUTE_MS = 60_000;
/** How long after a refusal the image is asked for once more. */
export const DENIED_RETRY_MS = 5_000;

/** Most images and failures kept, and most bytes of images; the longest unused go first. */
export const MAX_KEPT_IMAGES = 60;
export const MAX_KEPT_IMAGE_BYTES = 40 * 1024 * 1024;

/** Why an image has no thumbnail: why reading it failed, or `broken` when its bytes don't decode. */
export type ImageFailure = FileOpenFailure | "broken";
export type DeliveredImageState = { blob: Blob } | { failure: ImageFailure };

/** Failures that asking again would not change while the conversation is open. */
const LASTING: ReadonlySet<ImageFailure> = new Set<ImageFailure>(["denied", "gone", "too-large", "unexpected", "invalid", "broken"]);

/** Whether an image's state is final while its conversation is open: shown, or failed for good. */
export const isSettled = (state: DeliveredImageState | undefined): boolean =>
  state !== undefined && ("blob" in state || LASTING.has(state.failure));

interface Kept {
  /** The verified key (`PREVIEW_PART`) of whoever the image was read for. */
  owner: string;
  state: DeliveredImageState;
}
const kept = new Map<string, Kept>();
let keptBytes = 0;

const bytesOf = (state: DeliveredImageState) => ("blob" in state ? state.blob.size : 0);
const keyOf = (owner: string, scope: AgentFileScope, path: string) => JSON.stringify([owner, scope.workspaceId, scope.sessionKey, path]);

function drop(key: string): void {
  const entry = kept.get(key);
  if (!entry) return;
  keptBytes -= bytesOf(entry.state);
  kept.delete(key);
}

/** What is kept for an image `owner` saw in this conversation; nothing for anyone not verified. */
export function keptImage(owner: string | null, scope: AgentFileScope, path: string): DeliveredImageState | undefined {
  if (!owner) return undefined;
  const key = keyOf(owner, scope, path);
  const entry = kept.get(key);
  if (!entry) return undefined;
  // Used now, so it is the last to go.
  kept.delete(key);
  kept.set(key, entry);
  return entry.state;
}

/** Keeps an image, or a failure asking again would not change, for `owner` while the conversation is open. */
export function keepImage(owner: string | null, scope: AgentFileScope, path: string, state: DeliveredImageState): void {
  if (!owner) return;
  const key = keyOf(owner, scope, path);
  drop(key);
  if (!isSettled(state)) return;
  kept.set(key, { owner, state });
  keptBytes += bytesOf(state);
  for (const oldest of kept.keys()) {
    if (kept.size <= MAX_KEPT_IMAGES && keptBytes <= MAX_KEPT_IMAGE_BYTES) break;
    drop(oldest);
  }
}

/** Forgets every kept image (another conversation, account or workspace). */
export function clearDeliveredImages(): void {
  kept.clear();
  keptBytes = 0;
}

// An account signed out on purpose (here or in another window): its images go.
keepUntilSignOut({
  keys: () => new Set([...kept.values()].map((k) => k.owner)),
  discard(owners) {
    const gone = new Set(owners);
    for (const [key, k] of [...kept]) if (gone.has(k.owner)) drop(key);
  },
});

/** Reads waiting for their turn, oldest first; when reads started in the last minute; how many run now. */
const waiting: (() => void)[] = [];
let started: number[] = [];
let running = 0;
/** No read starts before this time: the server said there were too many. */
let heldUntil = 0;
let wake: ReturnType<typeof setTimeout> | undefined;

function startReads(): void {
  const now = Date.now();
  started = started.filter((at) => now - at < MINUTE_MS);
  while (waiting.length > 0 && running < MAX_IMAGE_READS && started.length < IMAGE_READS_PER_MINUTE && now >= heldUntil) {
    running++;
    started.push(now);
    waiting.shift()?.();
  }
  if (waiting.length === 0 || wake !== undefined) return;
  // A read that ends starts the next one; only a full minute or a hold needs a timer.
  const next = Math.max(heldUntil, started.length >= IMAGE_READS_PER_MINUTE ? (started[0] ?? now) + MINUTE_MS : 0);
  if (next <= now) return;
  wake = setTimeout(() => {
    wake = undefined;
    startReads();
  }, next - now);
}

/** Resolves when this read may start; rejects, leaving the line, once `signal` aborts. */
function turn(signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const leave = () => {
      const at = waiting.indexOf(start);
      if (at >= 0) waiting.splice(at, 1);
      reject(signal.reason);
    };
    const start = () => {
      signal.removeEventListener("abort", leave);
      resolve();
    };
    signal.addEventListener("abort", leave, { once: true });
    waiting.push(start);
    startReads();
  });
}

/** Resolves after `ms`; rejects at once when `signal` aborts. */
function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const stop = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", stop);
      resolve();
    }, ms);
    signal.addEventListener("abort", stop, { once: true });
  });
}

/**
 * Reads one delivered image when its turn comes. The server refuses a file until the reply that
 * delivered it is saved, a moment after the reply arrives, so a refusal is believed only when a
 * second read says so too. No other failure is tried again here, and one for too many requests
 * also holds every read that has not started for a minute. Rejects only when `signal` aborts.
 */
export async function readDeliveredImage(
  transport: Transport,
  scope: AgentFileScope,
  path: string,
  signal: AbortSignal,
): Promise<DeliveredImageState> {
  const first = await readOnce(transport, scope, path, signal);
  if (!("failure" in first) || first.failure !== "denied") return first;
  await pause(DENIED_RETRY_MS, signal);
  return readOnce(transport, scope, path, signal);
}

async function readOnce(transport: Transport, scope: AgentFileScope, path: string, signal: AbortSignal): Promise<DeliveredImageState> {
  await turn(signal);
  try {
    const blob = await transport.request<Blob>("chat.file.image", { ...scope, path }, { signal });
    signal.throwIfAborted();
    if (blob.size > MAX_IMAGE_BYTES) return { failure: "too-large" };
    const size = rasterImageSize(new Uint8Array(await blob.arrayBuffer()));
    signal.throwIfAborted();
    if (!size) return { failure: "broken" };
    return size.width * size.height > MAX_IMAGE_PIXELS ? { failure: "too-large" } : { blob };
  } catch (error) {
    signal.throwIfAborted();
    const failure = fileOpenFailure(error);
    if (failure === "rate-limited") heldUntil = Date.now() + MINUTE_MS;
    return { failure };
  } finally {
    running--;
    startReads();
  }
}

/** Test seam: forgets kept images and every past or waiting read. */
export function resetDeliveredImages(): void {
  clearDeliveredImages();
  clearTimeout(wake);
  wake = undefined;
  waiting.length = 0;
  started = [];
  running = 0;
  heldUntil = 0;
}
