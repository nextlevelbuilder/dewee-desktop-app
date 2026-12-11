import { onTestFinished } from "vitest";

/**
 * For the rest of the current test, the shortcut formatter sees macOS. jsdom reports an
 * empty `navigator.platform`, which the formatter treats as Windows or Linux.
 */
export function onMac(): void {
  Object.defineProperty(window.navigator, "platform", { value: "MacIntel", configurable: true });
  onTestFinished(() => {
    Reflect.deleteProperty(window.navigator, "platform");
  });
}
