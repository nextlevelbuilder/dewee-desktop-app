import { useEffect, useRef, useState } from "react";
import { useRuntime, useT } from "../../runtime";
import { useCertificateCopy } from "../start/use-certificate-warning";
import { type DeliveredImageState, type ImageFailure, isSettled, keepImage, keptImage, readDeliveredImage } from "./delivered-image-store";
import { PREVIEW_PART } from "./local-image-previews";
import type { AgentFileScope } from "./markdown-text";
import { markdownMessages } from "./messages";
import { SentImagePreview } from "./sent-image-preview";
import { useVerifiedKey } from "./verified-key";

/** How far outside the message log an image starts loading. */
const NEAR = "400px 0px";

const FAILURE_COPY: Partial<Record<ImageFailure, "imageDenied" | "imageGone" | "imageTooLarge" | "imageOffline" | "imageRateLimited">> = {
  denied: "imageDenied",
  gone: "imageGone",
  "too-large": "imageTooLarge",
  offline: "imageOffline",
  "rate-limited": "imageRateLimited",
};

/** What a thumbnail's caller may add: its own lightbox, and the file's download. */
interface Actions {
  onOpen?: () => void;
  download?: () => void;
}

/**
 * Reads delivered images for a lightbox, which may show one whose thumbnail was never mounted:
 * from those kept, or through the same bounded line as the thumbnails.
 */
export function useDeliveredRead(scope: AgentFileScope | null): (path: string) => (signal: AbortSignal) => Promise<Blob | string> {
  const owner = useVerifiedKey(PREVIEW_PART);
  const { transport } = useRuntime();
  const t = useT(markdownMessages);
  const certificate = useCertificateCopy();
  return (path) => async (signal) => {
    if (!scope) return t("imageNoPreview");
    let state = keptImage(owner, scope, path);
    if (!state || !isSettled(state)) {
      state = await readDeliveredImage(transport, scope, path, signal);
      keepImage(owner, scope, path, state);
    }
    if ("blob" in state) return state.blob;
    const why = t(FAILURE_COPY[state.failure] ?? "imageNoPreview");
    return state.failure === "offline" ? certificate.title(why) : why;
  };
}

/**
 * An image an agent delivered, as a thumbnail that opens a larger preview. It is read only once
 * its place comes near the view (`chat.file.image`, bounded and checked by the host), and the
 * read is dropped when it leaves again or unmounts. After a failure that may pass, it is read again
 * when it next comes near or the device is back online, and after too many requests once the hold
 * on reads ends. Its box has one size from the start, whether
 * it waits, shows the image or says there is none, so nothing under it moves; the file's own link
 * is the caller's and stays usable throughout.
 */
export function DeliveredImage({ scope, path, name, ...actions }: { scope: AgentFileScope; path: string; name: string } & Actions) {
  const owner = useVerifiedKey(PREVIEW_PART);
  // Another reader, conversation or file starts afresh.
  return <Thumbnail key={JSON.stringify([owner, scope, path])} owner={owner} scope={scope} path={path} name={name} {...actions} />;
}

function Thumbnail({
  owner,
  scope,
  path,
  name,
  onOpen,
  download,
}: { owner: string | null; scope: AgentFileScope; path: string; name: string } & Actions) {
  const t = useT(markdownMessages);
  const { transport } = useRuntime();
  const certificate = useCertificateCopy();
  const box = useRef<HTMLDivElement>(null);
  const [near, setNear] = useState(false);
  const [state, setState] = useState<DeliveredImageState | undefined>(() => keptImage(owner, scope, path));
  /** Asks once more, when an earlier read failed in a way that may have passed. */
  const [attempt, setAttempt] = useState(0);
  const settled = isSettled(state);
  const offline = state !== undefined && "failure" in state && state.failure === "offline";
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

  // The hosts' connection state only says who is signed in, so the browser says when it is back.
  useEffect(() => {
    if (!offline) return;
    const again = () => setAttempt((n) => n + 1);
    window.addEventListener("online", again);
    return () => window.removeEventListener("online", again);
  }, [offline]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: `attempt` only starts another read
  useEffect(() => {
    if (settled || !near) return;
    const reading = new AbortController();
    readDeliveredImage(transport, { workspaceId, sessionKey }, path, reading.signal).then(
      (done) => {
        if (reading.signal.aborted) return;
        keepImage(owner, { workspaceId, sessionKey }, path, done);
        setState(done);
        // It waits in line again, behind the hold this answer put on every read.
        if ("failure" in done && done.failure === "rate-limited") setAttempt((n) => n + 1);
      },
      () => {
        // Stopped: it scrolled away or its message is gone.
      },
    );
    return () => reading.abort();
  }, [settled, near, transport, owner, workspaceId, sessionKey, path, attempt]);

  const broken = () => {
    keepImage(owner, scope, path, { failure: "broken" });
    setState({ failure: "broken" });
  };
  return (
    <div className="md-image" ref={box} data-find="off">
      {state && "blob" in state ? (
        <SentImagePreview blob={state.blob} name={name} details="" still onError={broken} onOpen={onOpen} download={download} />
      ) : (
        <div className="md-image-box small muted" aria-busy={!state}>
          {offline ? (
            certificate.title(t("imageOffline"))
          ) : state ? (
            t(FAILURE_COPY[state.failure] ?? "imageNoPreview")
          ) : (
            <span className="sr">{t("imageLoading")}</span>
          )}
        </div>
      )}
    </div>
  );
}
