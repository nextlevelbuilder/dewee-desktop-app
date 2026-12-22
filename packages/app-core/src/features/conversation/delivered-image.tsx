import { useEffect, useRef, useState } from "react";
import { useRuntime, useT } from "../../runtime";
import { type DeliveredImageState, type ImageFailure, keepImage, keptImage, readDeliveredImage } from "./delivered-image-store";
import { PREVIEW_PART } from "./local-image-previews";
import type { AgentFileScope } from "./markdown-text";
import { markdownMessages } from "./messages";
import { SentImagePreview } from "./sent-image-preview";
import { useVerifiedKey } from "./verified-key";

/** How far outside the message log an image starts loading. */
const NEAR = "400px 0px";

const FAILURE_COPY: Partial<Record<ImageFailure, "imageDenied" | "imageGone" | "imageTooLarge">> = {
  denied: "imageDenied",
  gone: "imageGone",
  "too-large": "imageTooLarge",
};

/**
 * An image an agent delivered, as a thumbnail that opens a larger preview. It is read only once
 * its place comes near the view (`chat.file.image`, bounded and checked by the host), and the
 * read is dropped when it leaves again or unmounts. Its box has one size from the start, whether
 * it waits, shows the image or says there is none, so nothing under it moves; the file's own link
 * is the caller's and stays usable throughout.
 */
export function DeliveredImage({ scope, path, name }: { scope: AgentFileScope; path: string; name: string }) {
  const owner = useVerifiedKey(PREVIEW_PART);
  // Another reader, conversation or file starts afresh.
  return <Thumbnail key={JSON.stringify([owner, scope, path])} owner={owner} scope={scope} path={path} name={name} />;
}

function Thumbnail({ owner, scope, path, name }: { owner: string | null; scope: AgentFileScope; path: string; name: string }) {
  const t = useT(markdownMessages);
  const { transport } = useRuntime();
  const box = useRef<HTMLDivElement>(null);
  const [near, setNear] = useState(false);
  const [state, setState] = useState<DeliveredImageState | undefined>(() => keptImage(owner, scope, path));
  const settled = state !== undefined;
  const { workspaceId, sessionKey } = scope;

  useEffect(() => {
    if (settled || !box.current) return;
    if (typeof IntersectionObserver === "undefined") {
      setNear(true);
      return;
    }
    // The log itself is the root: a margin around the window would not reach past the log's edge.
    const watch = new IntersectionObserver((entries) => setNear(entries.at(-1)?.isIntersecting ?? false), {
      root: box.current.closest(".cv-list"),
      rootMargin: NEAR,
    });
    watch.observe(box.current);
    return () => watch.disconnect();
  }, [settled]);

  useEffect(() => {
    if (settled || !near) return;
    const reading = new AbortController();
    readDeliveredImage(transport, { workspaceId, sessionKey }, path, reading.signal).then(
      (done) => {
        if (reading.signal.aborted) return;
        keepImage(owner, { workspaceId, sessionKey }, path, done);
        setState(done);
      },
      () => {
        // Stopped: it scrolled away or its message is gone.
      },
    );
    return () => reading.abort();
  }, [settled, near, transport, owner, workspaceId, sessionKey, path]);

  const broken = () => {
    keepImage(owner, scope, path, { failure: "broken" });
    setState({ failure: "broken" });
  };
  return (
    <div className="md-image" ref={box} data-find="off">
      {state && "blob" in state ? (
        <SentImagePreview blob={state.blob} name={name} details="" onError={broken} />
      ) : (
        <div className="md-image-box small muted" aria-busy={!state}>
          {state ? t(FAILURE_COPY[state.failure] ?? "imageNoPreview") : <span className="sr">{t("imageLoading")}</span>}
        </div>
      )}
    </div>
  );
}
