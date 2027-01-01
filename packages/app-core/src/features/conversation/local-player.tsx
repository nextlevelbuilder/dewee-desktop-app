import { Button, Dialog } from "@dewee/ui";
import { useEffect, useRef, useState } from "react";
import { useT } from "../../runtime";
import { isPlayable } from "./local-image-previews";
import { mediaMessages } from "./media-messages";
import { convMessages } from "./messages";
import { TextPreviewDialog } from "./text-preview";
import { useObjectUrl } from "./use-object-url";

/** Only bytes already on this device. No autoplay, playlists, remote playback or remote URLs. */
export function LocalPlayer({ blob, name }: { blob: Blob; name: string }) {
  const url = useObjectUrl(isPlayable(blob.type) ? blob : undefined);
  return url ? <Player key={url} url={url} name={name} video={blob.type.startsWith("video/")} /> : null;
}

function Player({ url, name, video }: { url: string; name: string; video: boolean }) {
  const t = useT(mediaMessages);
  const ref = useRef<HTMLMediaElement | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const node = ref.current;
    if (!node) return;
    node.src = url;
    // Revoking the URL alone doesn't stop an already buffered video in picture-in-picture.
    return () => {
      if (document.pictureInPictureElement === node) void document.exitPictureInPicture().catch(() => {});
      node.pause();
      node.removeAttribute("src");
      node.load();
    };
  }, [url]);
  const props = {
    controls: true,
    tabIndex: 0,
    preload: "metadata",
    disableRemotePlayback: true,
    "aria-label": name,
    style: { width: "100%", maxHeight: "60dvh" },
    onError: () => setFailed(true),
    ref: (node: HTMLMediaElement | null) => {
      ref.current = node;
    },
  } as const;
  // The browser's controls offer picture-in-picture where available and expose embedded tracks.
  return (
    <>
      {video ? <video {...props} playsInline /> : <audio {...props} />}
      {failed && <p role="alert">{t("playbackFailed")}</p>}
    </>
  );
}

export function LocalFileDialog(props: React.ComponentProps<typeof TextPreviewDialog>) {
  const t = useT(mediaMessages);
  const c = useT(convMessages);
  const { blob, name, details, download, onClose } = props;
  if (!isPlayable(blob.type)) return <TextPreviewDialog {...props} />;
  return (
    <Dialog open title={name} onClose={onClose}>
      <div data-find="off">
        <div className="row between">
          <bdi className="cv-msg-file-name" dir="auto">
            {name}
          </bdi>
          <Button onClick={onClose}>{c("previewClose")}</Button>
        </div>
        <LocalPlayer blob={blob} name={name} />
        <div className="row wrap">
          {details && <span className="small muted grow">{details}</span>}
          {download && (
            <Button
              small
              onClick={() => {
                onClose();
                download();
              }}
            >
              {t("download")}
            </Button>
          )}
        </div>
      </div>
    </Dialog>
  );
}
