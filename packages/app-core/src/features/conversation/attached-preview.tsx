import { Icon } from "@dewee/ui";
import { useState } from "react";
import { useT } from "../../runtime";
import { ImageLightbox } from "./image-lightbox";
import { isPreviewable, isPreviewableImage } from "./local-image-previews";
import { mediaMessages } from "./media-messages";
import { TextPreviewDialog } from "./text-preview";

/** The preview button of a file in the composer, for what this app can show before it is sent. */
export function AttachedPreview({ file, name }: { file: File; name: string }) {
  const t = useT(mediaMessages);
  const [open, setOpen] = useState(false);
  if (!isPreviewable(file)) return null;
  const close = () => setOpen(false);
  return (
    <>
      <button
        type="button"
        className="btn-g btn-sm"
        aria-label={t("previewFile", { name })}
        title={t("previewFile", { name })}
        aria-haspopup="dialog"
        onClick={() => setOpen(true)}
      >
        <Icon name="expand" size={14} />
      </button>
      {open &&
        (isPreviewableImage(file.type) ? (
          <ImageLightbox images={[{ name, source: file }]} start={0} onClose={close} />
        ) : (
          <TextPreviewDialog blob={file} name={name} onClose={close} />
        ))}
    </>
  );
}
