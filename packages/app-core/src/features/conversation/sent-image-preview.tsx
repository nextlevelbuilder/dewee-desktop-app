import { Button, Dialog } from "@dewee/ui";
import { useEffect, useState } from "react";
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

/**
 * An image a person attached on this device, as a thumbnail button that opens a larger preview
 * in a modal dialog (Escape or Close shuts it, and focus returns to the thumbnail). While the
 * image decodes the thumbnail is a skeleton; an image that does not decode calls `onError`, so
 * the caller shows the file's chip with a plain reason instead.
 */
export function SentImagePreview({
  blob,
  name,
  details,
  onError,
}: {
  blob: Blob;
  /** The file's shown name, or its kind when it has none. */
  name: string;
  /** Kind and size, as the chip would show them. */
  details: string;
  onError: () => void;
}) {
  const t = useT(convMessages);
  const url = useObjectUrl(blob);
  const [loaded, setLoaded] = useState(false);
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
        {url && <img src={url} alt="" draggable={false} onLoad={() => setLoaded(true)} onError={onError} />}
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
