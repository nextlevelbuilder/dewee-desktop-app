import { getCurrentWindow } from "@tauri-apps/api/window";

/**
 * Lets the app confirm before the main window closes (`Runtime.onCloseRequested`). The
 * WebView's `beforeunload` is not a reliable prompt when a native window closes, so the
 * close request is held until `confirm` resolves; the window closes only on true.
 *
 * Closing the window needs the `core:window:allow-destroy` permission
 * (`src-tauri/capabilities/window-close.json`). If listening fails, the window keeps
 * closing as it would without a guard, and the failure is reported.
 */
export function onCloseRequested(confirm: () => Promise<boolean>): () => void {
  let unlisten: (() => void) | null = null;
  let stopped = false;
  getCurrentWindow()
    .onCloseRequested(async (event) => {
      let close = false;
      try {
        close = await confirm();
      } catch (error) {
        // Never lose work because the question itself failed: keep the window open.
        console.error("Close confirmation failed", error);
      }
      if (!close) event.preventDefault();
    })
    .then(
      (stop) => {
        if (stopped) stop();
        else unlisten = stop;
      },
      (error: unknown) => console.error("Could not guard the window close", error),
    );
  return () => {
    stopped = true;
    unlisten?.();
  };
}
