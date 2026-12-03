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
 * (`src-tauri/src/end_session.rs`). Linux is not asked; there the host holds logouts back
 * through the desktop's session manager while unsent work is reported, and this prompt does
 * not show (same file).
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
 * `Runtime.reportUnsent` for the desktop host: hands each report to the `report_unsent`
 * command. Reports are numbered from the page's start time in microseconds, one more each
 * time, so the numbers keep growing across page loads: a report that arrives after a newer
 * one, even from an earlier page, is ignored, and the host never keeps an old answer. A
 * report that fails is logged; the host then keeps its previous one.
 */
export function createUnsentReporter(invoke: Invoke, pageStart: number = performance.timeOrigin): (reason: string | null) => void {
  let seq = Math.floor(pageStart * 1000);
  return (reason) => {
    seq += 1;
    invoke("report_unsent", { seq, reason }).catch((error: unknown) => console.error("Could not tell the host about unsent work", error));
  };
}
