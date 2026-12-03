import { getCurrentWindow } from "@tauri-apps/api/window";

/**
 * Lets the app confirm before the main window closes (`Runtime.onCloseRequested`). The
 * WebView's `beforeunload` is not a reliable prompt when a native window closes, so the
 * close request is held until `confirm` resolves; the window closes only on true.
 *
 * Closing the window needs the `core:window:allow-destroy` permission
 * (`src-tauri/capabilities/window-close.json`). If listening fails, the window keeps
 * closing as it would without a guard, and the failure is reported.
 *
 * On macOS, Cmd+Q and the app menu's Quit close the main window too (the app menu in
 * `src-tauri/src/lib.rs`), so this prompt answers them. On Windows and Linux, closing the
 * main window is how the app quits, so the prompt covers that.
 *
 * When the OS ends the app (the macOS Dock's Quit, logging out, restarting or shutting
 * down), the host must answer at once and cannot wait for this prompt. It answers from the
 * last unsent-work report (`createUnsentReporter`): with nothing unsent the app ends; with
 * unsent work it refuses, then asks the main window to close so this prompt shows
 * (`src-tauri/src/end_session.rs`). Linux is not asked; there the host asks the desktop
 * to inhibit logouts while unsent work is reported, and this prompt does not show (same
 * file).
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

/** Calls a native host command (`hostBridge.invoke`). */
type Invoke = (command: string, args: Record<string, unknown>) => Promise<unknown>;

/**
 * `Runtime.reportUnsent` for the desktop host. It first opens the page with the host
 * (`open_page`), which gives it an id newer than any earlier page's, then hands each report
 * to the `report_unsent` command with that id and a number one higher each time. The host
 * takes reports only from the open page and only newer ones: a report from a page that has
 * gone, or one that arrives after a newer one, is ignored, and the host never keeps an old
 * answer. Reports wait for the id, in order. Opening is tried twice. If the page still
 * cannot open, that is logged (the host's error, never a report) and nothing the page
 * reports counts: the host treats it as having nothing unsent, so a logout or shutdown is
 * not held (fail-open, as when the host cannot answer). A failed report is logged too.
 */
export function createUnsentReporter(invoke: Invoke): (reason: string | null) => void {
  const open = async () => {
    const id = await invoke("open_page", {});
    if (typeof id !== "number") throw new Error(`open_page answered ${JSON.stringify(id)}`);
    return id;
  };
  const page = open().catch(open);
  page.catch((error: unknown) => console.error("Could not open this page with the host", error));
  let seq = 0;
  return (reason) => {
    seq += 1;
    const sent = seq;
    page.then(
      (id) =>
        invoke("report_unsent", { page: id, seq: sent, reason }).catch((error: unknown) =>
          console.error("Could not tell the host about unsent work", error),
        ),
      // Already logged once, above.
      () => undefined,
    );
  };
}
