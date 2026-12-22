/**
 * Whether a key press belongs to an input method (Vietnamese Telex, Japanese, Chinese), so it is
 * not a command. `isComposing` alone misses WebKit (Safari and the macOS desktop WebView), which
 * ends the composition before the Enter that confirms it and marks that key only with code 229.
 */
export function isComposingKey(e: Pick<KeyboardEvent, "isComposing" | "keyCode">): boolean {
  return e.isComposing || e.keyCode === 229;
}
