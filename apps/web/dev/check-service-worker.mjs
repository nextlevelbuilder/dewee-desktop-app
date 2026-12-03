// Checks the built service worker (dist/sw.js) after `vite build`: every page navigation
// reaches the network, and only a failed one gets the precached shell, with frames off.
// A cached page would keep the content policy it was cached with (src/pwa-navigation.ts).
import { readFileSync } from "node:fs";

const sw = readFileSync(new URL("../dist/sw.js", import.meta.url), "utf8");
const problems = [];
if (/createHandlerBoundToURL|NavigationRoute/.test(sw)) problems.push("a navigation is answered from the precache");
// The precache route is registered before the navigation route; by default it answers `/`
// (its directory index) with the precached index.html, so it must have none.
if (!/precacheAndRoute\(\[[\s\S]*?\],\s*\{[^}]*directoryIndex:\s*null/.test(sw)) {
  problems.push("the precache answers / with index.html (directoryIndex is not null)");
}
// The precache route also answers its own URLs, so the shell is precached under a query that
// `/index` and `/index.html` never match (src/pwa-navigation.ts).
if (/url:\s*"index\.html"/.test(sw)) problems.push("the precache answers /index.html with the shell");
if (!/url:\s*"index\.html\?app-shell"/.test(sw)) problems.push("the app shell is not precached, so there is no offline page");
const routes = sw.match(/registerRoute\(/g)?.length ?? 0;
if (routes !== 1) problems.push(`expected one runtime route, found ${routes}`);
for (const [part, why] of [
  ['"navigate"', "the route matches page navigations"],
  ["NetworkOnly", "navigations reach the network"],
  ["handlerDidError", "a failed navigation has a fallback"],
  ["frame-src 'none'", "the fallback switches frames off"],
]) {
  if (!sw.includes(part)) problems.push(`missing ${part}: ${why}`);
}
if (problems.length > 0) {
  console.error(`dist/sw.js: ${problems.join("; ")}`);
  process.exit(1);
}
console.log("dist/sw.js: navigations, including /, /index and /index.html, reach the network; the offline shell has frames off");
