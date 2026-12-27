import { Button, Dialog } from "@dewee/ui";
import { useEffect, useRef, useState } from "react";
import { useT } from "../../runtime";
import { convMessages } from "./messages";

/**
 * An object URL for `blob` while the component is mounted, revoked when it unmounts or the
 * blob changes. The URL is `blob:`, which the desktop CSP (`img-src 'self' data: blob:`) and
 * the web CSP allow, and it names bytes already on this device: nothing is fetched.
 */
function useObjectUrl(blob: Blob): string | undefined {
  const [url, setUrl] = useState<string>();
  useEffect(() => {
    const next = URL.createObjectURL(blob);
    setUrl(next);
    return () => URL.revokeObjectURL(next);
  }, [blob]);
  return url;
}

/** The thumbnail's size in `conversation.css`. */
const THUMB = { width: 120, height: 90 };

/** Draws `img`'s first frame over the whole of `canvas`, cropped as `object-fit: cover`; false when it can't. */
function drawStill(img: HTMLImageElement, canvas: HTMLCanvasElement | null): boolean {
  const ctx = canvas?.getContext("2d");
  if (!canvas || !ctx) return false;
  const dots = window.devicePixelRatio || 1;
  canvas.width = Math.round(THUMB.width * dots);
  canvas.height = Math.round(THUMB.height * dots);
  const scale = Math.max(canvas.width / img.naturalWidth, canvas.height / img.naturalHeight);
  const width = img.naturalWidth * scale;
  const height = img.naturalHeight * scale;
  ctx.drawImage(img, (canvas.width - width) / 2, (canvas.height - height) / 2, width, height);
  return true;
}

/**
 * An image a person attached on this device, or one an agent delivered, as a thumbnail button that opens a larger preview
 * in a modal dialog (Escape or Close shuts it, and focus returns to the thumbnail). While the
 * image decodes the thumbnail is a skeleton; an image that does not decode calls `onError`, so
 * the caller shows the file's chip with a plain reason instead.
 */
export function SentImagePreview({
  blob,
  name,
  details,
  still = false,
  onError,
}: {
  blob: Blob;
  /** The file's shown name, or its kind when it has none. */
  name: string;
  /** Kind and size, as the chip would show them. */
  details: string;
  /** The thumbnail shows only the first frame: an animation plays in the preview, once asked for. */
  still?: boolean;
  onError: () => void;
}) {
  const t = useT(convMessages);
  const url = useObjectUrl(blob);
  const [loaded, setLoaded] = useState(false);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [drawn, setDrawn] = useState(false);
  const [open, setOpen] = useState(false);
  const [bigFailed, setBigFailed] = useState(false);
  const label = t("previewImage", { name });
  return (
    <>
      <button
        type="button"
        className="cv-msg-thumb"
        aria-label={label}
        title={[name, details].filter(Boolean).join(" · ")}
        aria-busy={!loaded}
        onClick={() => setOpen(true)}
      >
        {still && <canvas ref={canvas} hidden={!drawn} />}
        {url && !drawn && (
          <img
            src={url}
            alt=""
            draggable={false}
            onLoad={(e) => {
              if (still) setDrawn(drawStill(e.currentTarget, canvas.current));
              setLoaded(true);
            }}
            onError={onError}
          />
        )}
      </button>
      <Dialog open={open} onClose={() => setOpen(false)} title={name}>
        <div className="cv-preview">
          <div className="row between cv-preview-head">
            <bdi className="cv-msg-file-name" dir="auto">
              <b>{name}</b>
            </bdi>
            <Button onClick={() => setOpen(false)}>{t("previewClose")}</Button>
          </div>
          {/* The dialog's title already names the image, so the image adds no second name. */}
          {bigFailed ? (
            <p role="alert">{t("previewBroken")}</p>
          ) : (
            url && <img className="cv-preview-img" src={url} alt="" onError={() => setBigFailed(true)} />
          )}
          {details && <p className="muted small">{details}</p>}
        </div>
      </Dialog>
    </>
  );
}
