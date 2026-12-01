import { Button, Dialog } from "@dewee/ui";
import type { ReactNode } from "react";

/**
 * Confirmation for destructive or scope-changing actions. Focus starts on Cancel so
 * Enter never confirms by accident; Escape and the backdrop cancel.
 * `onCancel` must be stable (useCallback) because the dialog re-binds on change.
 */
export function ConfirmDialog({
  open,
  title,
  body,
  cancelLabel,
  confirmLabel,
  destructive,
  onCancel,
  onConfirm,
}: {
  open: boolean;
  title: string;
  body: ReactNode;
  cancelLabel: string;
  confirmLabel: string;
  destructive?: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  return (
    <Dialog open={open} onClose={onCancel} title={title}>
      <div className="pad col" style={{ gap: 12, padding: 22 }}>
        <h2 className="h2">{title}</h2>
        <div className="sub s13">{body}</div>
        <div className="row wrap" style={{ justifyContent: "flex-end" }}>
          <Button onClick={onCancel}>{cancelLabel}</Button>
          <Button variant={destructive ? "danger" : "primary"} onClick={onConfirm}>
            {confirmLabel}
          </Button>
        </div>
      </div>
    </Dialog>
  );
}
