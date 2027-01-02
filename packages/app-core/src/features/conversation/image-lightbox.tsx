import { Button, Dialog } from "@dewee/ui";
import { type KeyboardEvent, type PointerEvent, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useT } from "../../runtime";
import { useCertificateCopy } from "../start/use-certificate-warning";
import { mediaMessages } from "./media-messages";
import { convMessages, markdownMessages } from "./messages";
import { useObjectUrl } from "./use-object-url";
import "./media.css";

/** One image the lightbox can show. */
export interface LightboxImage {
  name: string;
  /** Kind and size, as the chip would show them. */
  details?: string;
  /**
   * The image's bytes: at hand, or read when it is shown. A read answers with the words to show
   * instead when there is no image, and rejects only once `signal` aborts.
   */
  source: Blob | ((signal: AbortSignal) => Promise<Blob | string>);
  /** An object URL the caller already holds for a `Blob` source, so no second one is made. */
  url?: string;
  /** Saves or opens the file through the host, which asks the server again whether it may. */
  download?: () => void;
}

export const ZOOM_STEPS = [100, 150, 200, 300, 400] as const;

/**
 * Images in a modal dialog, one at a time: Left and Right move between them, `+`, `-` and `0`
 * zoom between 100% and 400%, a zoomed image is panned by dragging or with the arrow keys once
 * its frame has focus, and `r` turns it a quarter. Escape or Close shuts it.
 */
export function ImageLightbox({ images, start, onClose }: { images: readonly LightboxImage[]; start: number; onClose: () => void }) {
  const [at, setAt] = useState(start);
  // Not on opening: the dialog places focus then, and remembers what to give it back to.
  const [moved, setMoved] = useState(false);
  const go = (next: number) => {
    setMoved(true);
    setAt(next);
  };
  const index = Math.min(at, images.length - 1);
  const image = images[index];
  if (!image) return null;
  return (
    <Dialog open onClose={onClose} title={image.name} full>
      <Viewer key={index} image={image} index={index} total={images.length} takeFocus={moved} go={go} onClose={onClose} />
    </Dialog>
  );
}

function Viewer({
  image,
  index,
  total,
  takeFocus,
  go,
  onClose,
}: {
  image: LightboxImage;
  index: number;
  total: number;
  takeFocus: boolean;
  go: (index: number) => void;
  onClose: () => void;
}) {
  const t = useT(mediaMessages);
  const c = useT(convMessages);
  const md = useT(markdownMessages);
  const certificate = useCertificateCopy();
  const { source } = image;
  const [read, setRead] = useState<Blob | string | undefined>(() => (typeof source === "function" ? undefined : source));
  // The source is read once per image shown: a new function for the same image is not a new read.
  const reader = useRef(source);
  useEffect(() => {
    const from = reader.current;
    if (typeof from !== "function") return;
    const reading = new AbortController();
    from(reading.signal).then(
      (done) => {
        if (!reading.signal.aborted) setRead(done);
      },
      () => {
        // Stopped: another image, or the lightbox closed.
      },
    );
    return () => reading.abort();
  }, []);
  const blob = typeof read === "string" ? undefined : read;
  const made = useObjectUrl(image.url ? undefined : blob);
  const url = image.url ?? made;
  const [broken, setBroken] = useState(false);
  const [zoom, setZoom] = useState(0);
  const [turns, setTurns] = useState(0);
  const [copied, setCopied] = useState<"imageCopied" | "imageCopyFailed">();
  const percent = ZOOM_STEPS[zoom] ?? 100;
  const stage = useRef<HTMLDivElement>(null);
  const drag = useRef<{ x: number; y: number }>(undefined);
  const zoomBy = (step: number) => setZoom((z) => Math.max(0, Math.min(ZOOM_STEPS.length - 1, z + step)));
  const move = (step: number) => {
    const next = index + step;
    if (next >= 0 && next < total) go(next);
  };
  // Moving to another image replaces the controls: focus stays in the dialog, so keys keep working.
  const focusStage = useRef(takeFocus);
  useEffect(() => {
    if (focusStage.current) stage.current?.focus();
  }, []);

  // Zooming and turning keep the middle of the image in view, not its top left corner.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the frame's size changes with these
  useLayoutEffect(() => {
    const frame = stage.current;
    if (!frame) return;
    frame.scrollLeft = (frame.scrollWidth - frame.clientWidth) / 2;
    frame.scrollTop = (frame.scrollHeight - frame.clientHeight) / 2;
  }, [percent, turns]);

  // A zoom button that reaches its limit switches off, and would take the focus (and with it the
  // keys) out of the dialog's content.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the zoom is what switches them off
  useLayoutEffect(() => {
    const focused = document.activeElement;
    if (focused instanceof HTMLButtonElement && focused.disabled) stage.current?.focus();
  }, [zoom]);

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    // A zoomed image's frame keeps the arrows, to scroll it.
    const panning = percent > 100 && e.target === stage.current;
    if (e.key === "ArrowLeft" && !panning) move(-1);
    else if (e.key === "ArrowRight" && !panning) move(1);
    else if (e.key === "+" || e.key === "=") zoomBy(1);
    else if (e.key === "-") zoomBy(-1);
    else if (e.key === "0") setZoom(0);
    else if (e.key === "r" || e.key === "R") setTurns((n) => (n + 1) % 4);
    else return;
    e.preventDefault();
    e.stopPropagation();
  };

  const startDrag = (e: PointerEvent) => {
    // A finger scrolls the frame by itself.
    if (e.pointerType !== "mouse" || e.button !== 0) return;
    drag.current = { x: e.clientX, y: e.clientY };
    e.currentTarget.setPointerCapture?.(e.pointerId);
  };
  const pan = (e: PointerEvent) => {
    const from = drag.current;
    if (!from || !stage.current) return;
    stage.current.scrollLeft -= e.clientX - from.x;
    stage.current.scrollTop -= e.clientY - from.y;
    drag.current = { x: e.clientX, y: e.clientY };
  };
  const endDrag = () => {
    drag.current = undefined;
  };

  const canCopy = typeof ClipboardItem !== "undefined" && !!navigator.clipboard?.write;
  const copy = () => {
    if (!blob) return;
    setCopied(undefined);
    // The clipboard takes PNG only. The promise goes in at once, inside the click, as Safari asks.
    const failed = () => setCopied("imageCopyFailed");
    try {
      navigator.clipboard.write([new ClipboardItem({ "image/png": asPng(blob) })]).then(() => setCopied("imageCopied"), failed);
    } catch {
      // Some WebViews refuse the item itself.
      failed();
    }
  };

  // A read's words are kept; the certificate's replace "can't reach" only while its warning stands.
  const said = read === md("imageOffline") ? certificate.title(read) : read;
  const failure = typeof said === "string" ? said : broken ? c("previewBroken") : undefined;
  const shown = !!url && !failure;
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: shortcuts for the buttons below; each has its own control
    <div className="cv-preview cv-lightbox" data-find="off" onKeyDown={onKeyDown}>
      <div className="row between cv-preview-head">
        <bdi className="cv-msg-file-name" dir="auto">
          <b>{image.name}</b>
        </bdi>
        <Button onClick={onClose}>{c("previewClose")}</Button>
      </div>
      {/* The frame stays when there is no image, so focus and the arrow keys stay with it. */}
      {/* biome-ignore lint/a11y/useSemanticElements: a scrolling frame that takes focus for keyboard panning */}
      <div
        ref={stage}
        className={percent > 100 ? "cv-lightbox-stage cv-lightbox-zoomed" : "cv-lightbox-stage"}
        role="group"
        // biome-ignore lint/a11y/noNoninteractiveTabindex: keyboard users pan a zoomed image here
        tabIndex={0}
        aria-label={t("imageStage", { name: image.name, percent })}
        aria-busy={!url && !failure}
        onPointerDown={startDrag}
        onPointerMove={pan}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
      >
        {failure ? (
          <p role="alert">{failure}</p>
        ) : (
          <div className="cv-lightbox-frame" style={{ width: `${percent}%`, height: `${percent}%` }}>
            {url ? (
              // The dialog's title already names the image, so the image adds no second name.
              <img
                className={turns % 2 ? "cv-preview-img cv-lightbox-sideways" : "cv-preview-img"}
                style={{ transform: `translate(-50%, -50%) rotate(${turns * 90}deg)` }}
                src={url}
                alt=""
                draggable={false}
                onError={() => setBroken(true)}
              />
            ) : (
              <span className="sr">{t("loading")}</span>
            )}
          </div>
        )}
      </div>
      <div className="row wrap cv-lightbox-tools">
        {total > 1 && (
          <>
            <Button small onClick={() => move(-1)} disabled={index === 0} aria-label={t("previousImage")}>
              ←
            </Button>
            <span className="small muted" role="status">
              {t("imagePosition", { n: index + 1, total })}
            </span>
            <Button small onClick={() => move(1)} disabled={index === total - 1} aria-label={t("nextImage")}>
              →
            </Button>
          </>
        )}
        <Button small onClick={() => zoomBy(-1)} disabled={!shown || zoom === 0} aria-label={t("zoomOut")}>
          −
        </Button>
        <Button small onClick={() => setZoom(0)} disabled={!shown || zoom === 0} aria-label={t("zoomReset", { percent })}>
          {percent}%
        </Button>
        <Button small onClick={() => zoomBy(1)} disabled={!shown || zoom === ZOOM_STEPS.length - 1} aria-label={t("zoomIn")}>
          +
        </Button>
        <Button small onClick={() => setTurns((n) => (n + 1) % 4)} disabled={!shown}>
          {t("rotate")}
        </Button>
        {canCopy && (
          <Button small onClick={copy} disabled={!shown}>
            {t("copyImage")}
          </Button>
        )}
        {image.download && (
          <Button
            small
            onClick={() => {
              // How the download went is said under the message, which this dialog covers.
              onClose();
              image.download?.();
            }}
          >
            {t("download")}
          </Button>
        )}
      </div>
      <p className="small muted" role="status">
        {copied ? t(copied) : ""}
      </p>
      {image.details && <p className="muted small">{image.details}</p>}
    </div>
  );
}

/** `blob`'s first frame as a PNG, the one image type every clipboard takes. */
async function asPng(blob: Blob): Promise<Blob> {
  if (blob.type === "image/png") return blob;
  const bitmap = await createImageBitmap(blob);
  const canvas = document.createElement("canvas");
  canvas.width = bitmap.width;
  canvas.height = bitmap.height;
  const context = canvas.getContext("2d");
  context?.drawImage(bitmap, 0, 0);
  bitmap.close();
  // Without a context the canvas is blank, and a blank image must not be reported as copied.
  if (!context) throw new Error("no canvas");
  return new Promise((resolve, reject) => canvas.toBlob((png) => (png ? resolve(png) : reject(new Error("no png"))), "image/png"));
}
