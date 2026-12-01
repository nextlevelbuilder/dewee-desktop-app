import type { Locale } from "@dewee/core";
import type { AppProfile, CatalogEntry } from "../types";

/**
 * Demo-only sample view for the catalog's installed mini-apps. It stands in for a
 * `ui://` resource an MCP server would serve: one static document that speaks the
 * MCP Apps handshake and renders the sample data the host sends it. Loaded only by
 * demo builds (see `panel-body.tsx`); stable builds never emit this module.
 *
 * The document never interpolates data into markup: every value arrives over the
 * bridge as a tool result and is written with `textContent`.
 */
export const SAMPLE_VIEW_DOCUMENT = `<!doctype html>
<html lang="en" id="dewee-sample-mini-app">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'none'">
<style>
  :root { color-scheme: light dark; font: 13px/1.45 system-ui, sans-serif; }
  body { margin: 0; padding: 12px; color: #1d1b26; background: #fff; }
  :root[data-theme="dark"] body { color: #ecebf3; background: #17161d; }
  h1 { font-size: 15px; margin: 0 0 4px; }
  p { margin: 0 0 12px; opacity: .8; }
  ul { margin: 0; padding: 0; list-style: none; }
  li { padding: 8px 0; border-top: 1px solid rgba(127,127,127,.25); }
  .eyebrow { font-size: 11px; letter-spacing: .06em; text-transform: uppercase; opacity: .7; }
</style>
</head>
<body>
<div class="eyebrow" id="marker"></div>
<h1 id="title"></h1>
<p id="summary"></p>
<ul id="rows"></ul>
<script>
(function () {
  var parent = window.parent;
  var send = function (m) { m.jsonrpc = "2.0"; parent.postMessage(m, "*"); };
  var height = function () { send({ method: "ui/notifications/size-changed", params: { width: document.documentElement.scrollWidth, height: document.documentElement.scrollHeight } }); };
  var render = function (data) {
    if (!data || typeof data !== "object") return;
    document.getElementById("marker").textContent = String(data.marker || "");
    document.getElementById("title").textContent = String(data.title || "");
    document.getElementById("summary").textContent = String(data.summary || "");
    var list = document.getElementById("rows");
    list.textContent = "";
    (Array.isArray(data.rows) ? data.rows : []).forEach(function (row) {
      var li = document.createElement("li");
      li.textContent = String(row);
      list.appendChild(li);
    });
    height();
  };
  window.addEventListener("message", function (event) {
    if (event.source !== parent) return;
    var m = event.data || {};
    if (m.id === 1 && m.result) {
      var ctx = m.result.hostContext || {};
      document.documentElement.dataset.theme = ctx.theme === "dark" ? "dark" : "light";
      if (ctx.locale) document.documentElement.lang = String(ctx.locale);
      send({ method: "ui/notifications/initialized" });
    } else if (m.method === "ui/notifications/tool-result") {
      render((m.params || {}).structuredContent);
    } else if (m.method === "ui/notifications/host-context-changed") {
      var next = m.params || {};
      if (next.theme) document.documentElement.dataset.theme = next.theme === "dark" ? "dark" : "light";
    } else if (m.method === "ui/resource-teardown" && m.id !== undefined) {
      send({ id: m.id, result: {} });
    }
  });
  send({ id: 1, method: "ui/initialize", params: { protocolVersion: "2026-01-26", appCapabilities: { availableDisplayModes: ["inline"] }, clientInfo: { name: "dewee-sample-view", version: "1" } } });
})();
</script>
</body>
</html>`;

/** The tool result a demo view renders: the catalog entry's own sample text, in the UI language. */
export function sampleToolResult(entry: CatalogEntry, profile: AppProfile | undefined, locale: Locale, marker: string) {
  return {
    structuredContent: {
      marker,
      title: entry.name,
      summary: entry.summary[locale],
      rows: (profile?.contributes ?? []).map((c) => c.detail[locale]),
    },
  };
}
