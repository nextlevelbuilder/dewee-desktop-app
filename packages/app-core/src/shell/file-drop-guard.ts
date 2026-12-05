/** True when a drag carries files from outside the page (not text, a link or a part of the page). */
export function carriesFiles(data: Pick<DataTransfer, "types"> | null | undefined): boolean {
  return !!data && [...data.types].includes("Files");
}

/** The window events the guard listens to. */
type DropTarget = Pick<Window, "addEventListener" | "removeEventListener">;

/**
 * Keeps a file dropped anywhere outside a drop zone from replacing the app. A browser, and
 * the desktop WebView once its native drop handling is off, opens a dropped file as the page
 * (`file:///…`), which loses everything unsent. A drop zone (the composer while attachments
 * are on) takes its own drops first and cancels them; every other file drag is shown as not
 * droppable and its drop is cancelled, including while attachments are off. Text and links
 * dragged within the page are left alone. Returns a function that removes the guard.
 */
export function guardFileDrops(target: DropTarget = window): () => void {
  const onDragOver = (drag: DragEvent) => {
    // A drop zone that accepts the files has already said so.
    if (drag.defaultPrevented || !carriesFiles(drag.dataTransfer)) return;
    drag.preventDefault();
    if (drag.dataTransfer) drag.dataTransfer.dropEffect = "none";
  };
  const onDrop = (drag: DragEvent) => {
    if (carriesFiles(drag.dataTransfer)) drag.preventDefault();
  };
  target.addEventListener("dragover", onDragOver);
  target.addEventListener("drop", onDrop);
  return () => {
    target.removeEventListener("dragover", onDragOver);
    target.removeEventListener("drop", onDrop);
  };
}
