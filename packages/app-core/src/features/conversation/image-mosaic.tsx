import { type ReactNode, useState } from "react";
import { useT } from "../../runtime";
import { ImageLightbox, type LightboxImage } from "./image-lightbox";
import { mediaMessages } from "./media-messages";

/** Tiles a mosaic shows; the rest are reached from the last one. */
export const MOSAIC_TILES = 4;

export interface MosaicImage extends LightboxImage {
  /** The thumbnail, which calls `open` to show this image in the mosaic's lightbox. */
  tile: (open: () => void) => ReactNode;
}

/**
 * Several images of one message as a grid whose size is fixed by how many there are, so nothing
 * under it moves as they load. One lightbox moves between all of them.
 */
export function ImageMosaic({ images }: { images: readonly MosaicImage[] }) {
  const t = useT(mediaMessages);
  const [open, setOpen] = useState<number>();
  const more = images.length - MOSAIC_TILES;
  return (
    <>
      <div className="cv-mosaic" data-count={Math.min(images.length, MOSAIC_TILES)} data-find="off">
        {images.slice(0, MOSAIC_TILES).map((image, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: two files may share a name; the list never reorders
          <div key={i} className="cv-mosaic-tile">
            {/* Under the "+N" button the thumbnail takes no focus: one tile, one tab stop. */}
            <div className="cv-mosaic-shot" inert={more > 0 && i === MOSAIC_TILES - 1}>
              {image.tile(() => setOpen(i))}
            </div>
            {more > 0 && i === MOSAIC_TILES - 1 && (
              <button type="button" className="cv-mosaic-more" aria-label={t("moreImages", { n: more })} onClick={() => setOpen(i)}>
                +{more}
              </button>
            )}
          </div>
        ))}
      </div>
      {open !== undefined && <ImageLightbox images={images} start={open} onClose={() => setOpen(undefined)} />}
    </>
  );
}
