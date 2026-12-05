// Read-only probe for the macOS density test (wkwebview.mjs), in that test's own build only.
// wkwebview-build.mjs loads it from the first script tag in <head> of a copy of the built app,
// so its observers are attached before the app's start-up script runs.
//
// It never changes the page's state: no storage, no attribute or style on the document. It
// reads the root's density when <body> is inserted, in the first animation frame that has a
// body and at DOMContentLoaded. After DOMContentLoaded it keeps the current readings in one
// node of its own, appended to <body> outside the app's root, where the test reads them
// through accessibility (as an image's label and as text).
(() => {
  const PREFIX = "DEWEE_DENSITY_PROBE ";
  const root = document.documentElement;
  const density = () => root.dataset.density ?? "unset";
  const launch = {};

  new MutationObserver((_, observer) => {
    if (!document.body) return;
    launch.body = density();
    observer.disconnect();
  }).observe(document, { childList: true, subtree: true });
  const frame = () => {
    if (document.body) launch.firstFrame = density();
    else requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);

  // How light the page's paper colour (--paper) is when painted, 0 to 1, on a white canvas
  // so a transparent colour reads light; null when the colour cannot be read.
  const paperLightness = () => {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 1;
    const context = canvas.getContext("2d");
    if (!context) return null;
    context.fillStyle = "#ffffff";
    context.fillRect(0, 0, 1, 1);
    context.fillStyle = "#ff00ff";
    context.fillStyle = getComputedStyle(root).getPropertyValue("--paper").trim();
    if (context.fillStyle === "#ff00ff") return null;
    context.fillRect(0, 0, 1, 1);
    const [r, g, b] = context.getImageData(0, 0, 1, 1).data;
    return Math.round(((0.2126 * r + 0.7152 * g + 0.0722 * b) / 255) * 1000) / 1000;
  };
  // What has keyboard focus, so the test can tell a key went to the radio it focused.
  const focused = () => {
    const el = document.activeElement;
    if (!el || el === document.body) return "body";
    const label = el.labels?.[0]?.textContent?.trim() ?? el.getAttribute("aria-label") ?? "";
    return `${el.tagName.toLowerCase()}${el.type ? `[${el.type}]` : ""} ${label}`.trim();
  };
  const readings = () => ({
    launch,
    density: density(),
    rowY: getComputedStyle(root).getPropertyValue("--space-row-y").trim(),
    theme: root.dataset.theme ?? "unset",
    paper: getComputedStyle(root).getPropertyValue("--paper").trim(),
    paperLightness: paperLightness(),
    reducedMotion: matchMedia("(prefers-reduced-motion: reduce)").matches,
    darkScheme: matchMedia("(prefers-color-scheme: dark)").matches,
    focused: focused(),
  });

  document.addEventListener("DOMContentLoaded", () => {
    launch.domContentLoaded = density();
    const out = document.createElement("div");
    out.style.cssText = "position:fixed;left:0;bottom:0;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap";
    const label = document.createElement("span");
    label.setAttribute("role", "img");
    const text = document.createElement("p");
    out.append(label, text);
    document.body.append(out);
    // Rewritten only when a reading changes; seq counts the rewrites.
    let last = "";
    let seq = 0;
    const update = () => {
      const now = JSON.stringify(readings());
      if (now === last) return;
      last = now;
      seq += 1;
      const value = `${PREFIX}${JSON.stringify({ seq, ...JSON.parse(now) })}`;
      label.setAttribute("aria-label", value);
      text.textContent = value;
    };
    update();
    setInterval(update, 250);
  });
})();
