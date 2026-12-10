import { Button } from "@dewee/ui";

/**
 * Extra style for a control that is off here. The switched-off look itself comes from the
 * shared `[aria-disabled="true"]` rules in @dewee/ui, so only the cursor is set inline (for
 * elements those rules do not cover). Off checkboxes stay controlled with a fixed
 * `checked`, so React reverts any toggle.
 */
export const OFF_STYLE = { cursor: "not-allowed" } as const;

/**
 * A designed control whose action is not available here. It has no click handler and
 * runs nothing. It uses aria-disabled rather than `disabled`, so keyboard and screen
 * reader users can still reach it and hear the reason it points at (`reasonId`).
 */
export function OffButton({
  label,
  reasonId,
  variant = "secondary",
  small,
}: {
  label: string;
  reasonId: string;
  variant?: "primary" | "secondary" | "ghost";
  small?: boolean;
}) {
  return (
    <Button variant={variant} small={small} aria-disabled="true" aria-describedby={reasonId}>
      {label}
    </Button>
  );
}
