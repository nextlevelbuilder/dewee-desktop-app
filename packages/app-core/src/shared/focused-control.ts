/**
 * The control that has focus, for a panel to give focus back to when it closes. Null when nothing
 * has it, or only the screen's frame, which the shell focuses after a navigation: that is no
 * control, so the panel falls back to its own stable one.
 */
export function focusedControl(): HTMLElement | null {
  const active = document.activeElement;
  return active instanceof HTMLElement && active !== document.body && !active.matches(".shell-route") ? active : null;
}
