import { isTextPreviewable } from "./text-preview-files";
import { keepUntilSignOut } from "./verified-key";

/**
 * The bytes of images, audio, video and text files a person sent from this device, kept so their message can
 * show a preview. The server keeps no readable copy of an uploaded file for a
 * client (history lists only its name, type, kind and size), so a preview is possible only
 * while this device still holds the file it sent: memory only, never written to storage, and
 * never sent anywhere. Keyed by the server's opaque reference to the upload, which only the
 * message that named it carries. Kept only from the moment of sending (a removed or unsent
 * file never is), cleared when the conversation, account or workspace changes, and discarded
 * for an account when it signs out.
 */

/** The `part` of the verified key previews are kept under: one per verified identity, not per conversation. */
export const PREVIEW_PART = "image-preview";

/** Image types a preview renders: the passive raster types. SVG and anything else stay a chip. */
const PREVIEWABLE = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

/** Most files remembered at once; the oldest is forgotten first. */
export const MAX_LOCAL_PREVIEWS = 40;

/** Each file with the verified key (`PREVIEW_PART`) it was sent under. */
const previews = new Map<string, { owner: string; blob: Blob }>();

/** True when `type` is an image type this app previews. */
export function isPreviewableImage(type: string | undefined): boolean {
  return !!type && PREVIEWABLE.has(type.toLowerCase());
}

/** Only local container types. Playlist formats can reference other resources. */
export function isPlayable(type: string): boolean {
  return /^(audio\/(?:mpeg|mp4|ogg|webm|wav|x-wav|x-m4a|aac|flac)|video\/(?:mp4|webm|ogg|quicktime))$/i.test(
    type.split(";")[0]?.trim() ?? "",
  );
}

/** True when this app has a preview for `file`. */
export function isPreviewable(file: Blob): boolean {
  const name = typeof File !== "undefined" && file instanceof File ? file.name : "";
  // An SVG is an image to the person, not text to read: it stays a chip.
  return isPlayable(file.type) || isPreviewableImage(file.type) || (!file.type.startsWith("image/") && isTextPreviewable(name, file.type));
}

/**
 * Remembers `file` as the preview of the upload `ref`, sent under the verified key `owner`, when
 * this app previews it. Whatever `ref` held before is forgotten first, so a file without a
 * preview never shows an earlier one.
 */
export function rememberLocalPreview(owner: string | null, ref: string, file: Blob): void {
  if (!ref) return;
  previews.delete(ref);
  // Nothing is kept for a sender who is not verified.
  if (!owner || !isPreviewable(file)) return;
  previews.set(ref, { owner, blob: file });
  while (previews.size > MAX_LOCAL_PREVIEWS) {
    const oldest = previews.keys().next().value;
    if (oldest === undefined) break;
    previews.delete(oldest);
  }
}

/**
 * The file remembered for the upload `ref`, only when it was sent under `viewer`, the verified
 * key (`PREVIEW_PART`) of whoever is looking now; nothing for anyone else or no one verified.
 */
export function localPreview(ref: string | undefined, viewer: string | null): Blob | undefined {
  const entry = ref ? previews.get(ref) : undefined;
  return entry && viewer && entry.owner === viewer ? entry.blob : undefined;
}

/** Forgets every remembered file (another conversation, account or workspace). */
export function clearLocalPreviews(): void {
  previews.clear();
}

// An account signed out on purpose (here or in another window): its images go.
keepUntilSignOut({
  keys: () => new Set([...previews.values()].map((p) => p.owner)),
  discard(keys) {
    const gone = new Set(keys);
    for (const [ref, p] of previews) if (gone.has(p.owner)) previews.delete(ref);
  },
});
