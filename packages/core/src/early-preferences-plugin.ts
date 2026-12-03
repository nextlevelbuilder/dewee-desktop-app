import { earlyPreferencesScript } from "./early-preferences";

/**
 * Build tooling for the web and desktop apps (their `vite.config.ts`), not part of the app.
 *
 * Serves `earlyPreferencesScript` as a same-origin file under `assets/`, and loads it from a
 * classic `<script>` at the start of `<head>`, right after `<meta charset>`: it runs before the
 * first paint, which a module script does not wait for. A file rather than inline code, because both apps' content
 * policy allows only `script-src 'self'`. Its name carries a hash of its content, so the web
 * Worker can cache it like every other asset and an update is never served stale.
 *
 * The script is the source of the functions it is built from, not lowered further. It uses
 * optional chaining, `??` and optional catch binding (ES2020, so Safari 13.1 or later), which
 * is within both apps' `build.target` of es2022. A WebView too old to parse it cannot run the
 * app bundle either; the script then does nothing and the app applies the preferences.
 *
 * Typed by shape rather than against Vite, so `@dewee/core` takes no build dependency.
 */

interface ServedResponse {
  setHeader(name: string, value: string): void;
  end(body: string): void;
}

interface EarlyPreferencesPlugin {
  name: string;
  configResolved(config: { base: string }): void;
  configureServer(server: { middlewares: { use(path: string, handle: (req: unknown, res: ServedResponse) => void): unknown } }): void;
  generateBundle(this: { emitFile(file: { type: "asset"; fileName: string; source: string }): string }): void;
  transformIndexHtml(html: string): string;
}

/** FNV-1a, enough to give each version of the script its own file name. */
function contentHash(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

const CHARSET = /<meta\s+charset\s*=[^>]*>/i;
const HEAD = /<head(?:\s[^>]*)?>/i;

export function earlyPreferences(): EarlyPreferencesPlugin {
  const source = earlyPreferencesScript();
  const fileName = `assets/early-preferences-${contentHash(source)}.js`;
  let base = "/";
  return {
    name: "dewee:early-preferences",
    configResolved(config) {
      base = config.base;
    },
    configureServer(server) {
      // Mounted under the base path: this middleware runs before Vite strips it.
      server.middlewares.use(`${base}${fileName}`, (_req, res) => {
        res.setHeader("Content-Type", "text/javascript; charset=utf-8");
        res.end(source);
      });
    },
    generateBundle() {
      this.emitFile({ type: "asset", fileName, source });
    },
    transformIndexHtml(html) {
      const tag = `<script src="${base}${fileName}"></script>`;
      // Matched with comments blanked out (same length, so positions hold): a commented-out
      // tag is not where the page's head or charset is.
      const live = html.replace(/<!--[\s\S]*?-->/g, (comment) => " ".repeat(comment.length));
      const at = CHARSET.exec(live) ?? HEAD.exec(live);
      if (!at) return `${tag}\n${html}`;
      const end = at.index + at[0].length;
      return `${html.slice(0, end)}\n    ${tag}${html.slice(end)}`;
    },
  };
}
