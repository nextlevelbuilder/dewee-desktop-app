/**
 * The bytes of images a person attached on this device, kept so their message can show a
 * thumbnail and a larger preview. The server keeps no readable copy of an uploaded file for a
 * client (history lists only its name, type, kind and size), so a preview is possible only
 * while this device still holds the file it sent: memory only, never written to storage,
 * lost on reload, and never sent anywhere. Keyed by the server's opaque reference to the
 * upload, which only the message that named it carries, so another account or conversation
 * never reaches it; the count is bounded instead of tied to sign-out.
 */

/** Image types a preview renders: the passive raster types. SVG and anything else stay a chip. */
const PREVIEWABLE = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

/** Most images remembered at once; the oldest is forgotten first. */
export const MAX_LOCAL_PREVIEWS = 40;

const previews = new Map<string, Blob>();

/** True when `type` is an image type this app previews. */
export function isPreviewableImage(type: string | undefined): boolean {
  return !!type && PREVIEWABLE.has(type.toLowerCase());
}

/** Remembers `file` as the preview of the upload `ref`, when it is an image this app previews. */
export function rememberLocalPreview(ref: string, file: Blob): void {
  if (!ref || !isPreviewableImage(file.type)) return;
  previews.delete(ref);
  previews.set(ref, file);
  while (previews.size > MAX_LOCAL_PREVIEWS) {
    const oldest = previews.keys().next().value;
    if (oldest === undefined) break;
    previews.delete(oldest);
  }
}

/** The image remembered for the upload `ref`, if this device still holds it. */
export function localPreview(ref: string | undefined): Blob | undefined {
  return ref ? previews.get(ref) : undefined;
}
