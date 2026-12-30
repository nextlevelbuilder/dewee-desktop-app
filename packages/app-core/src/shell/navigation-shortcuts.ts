import { useEffect } from "react";
import { useNavigate } from "react-router";
import type { Platform } from "../runtime";
import { isComposingKey } from "../shared/composing-key";
import { switchWorkspace, useClearWorkspaceData, useSession } from "./session";
import { bindingMatches, GLOBAL_SHORTCUTS, WORKSPACE_SHORTCUTS } from "./shortcut-registry";

/** The app's regions in the order F6 walks them; those absent or out of reach are passed over. */
const REGIONS = "header.topbar, nav.rail, .cv-side, main, .apppanel, .cv-inspector, nav.bottomnav";
const FOCUSABLE = 'a[href], button:not(:disabled), input:not(:disabled), select, textarea, [tabindex]:not([tabindex="-1"])';

const reachable = (el: Element) => {
  if (el.closest("[inert], [hidden]")) return false;
  for (let e: Element | null = el; e; e = e.parentElement) {
    const style = getComputedStyle(e);
    if (style.display === "none" || style.visibility === "hidden") return false;
  }
  return true;
};

/** Moves focus to the next region (or the previous one), into its first control. */
function cycleRegion(back: boolean) {
  const regions = [...document.querySelectorAll<HTMLElement>(REGIONS)].filter(reachable);
  if (regions.length === 0) return;
  const at = regions.findIndex((r) => r.contains(document.activeElement));
  const next = regions[at < 0 ? (back ? regions.length - 1 : 0) : (at + (back ? -1 : 1) + regions.length) % regions.length];
  if (!next) return;
  const target = [...next.querySelectorAll<HTMLElement>(FOCUSABLE)].find(reachable);
  if (target) return target.focus();
  next.tabIndex = -1;
  next.focus();
}

/** Keys that move around the app. None acts under a dialog or while an input method is composing. */
export function useNavigationShortcuts(host: Platform) {
  const navigate = useNavigate();
  const clear = useClearWorkspaceData();
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (isComposingKey(e) || document.querySelector('[aria-modal="true"]')) return;
      const is = (b: (typeof GLOBAL_SHORTCUTS)[keyof typeof GLOBAL_SHORTCUTS]) => bindingMatches(e, b, host);
      const slot = WORKSPACE_SHORTCUTS.findIndex((b) => bindingMatches(e, b, host));
      if (is(GLOBAL_SHORTCUTS.inbox)) navigate("/inbox");
      else if (is(GLOBAL_SHORTCUTS.historyBack)) navigate(-1);
      else if (is(GLOBAL_SHORTCUTS.historyForward)) navigate(1);
      else if (is(GLOBAL_SHORTCUTS.region)) cycleRegion(e.shiftKey);
      else if (slot >= 0) {
        const { workspaces, workspace } = useSession.getState();
        const to = workspaces[slot];
        if (!to || to.id === workspace?.id) return;
        void switchWorkspace(to, clear);
      } else return;
      e.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [host, navigate, clear]);
}
