import { earlyPreferencesScript } from "./early-preferences";

/**
 * Build tooling for the web and desktop apps (their `vite.config.ts`), not part of the app.
 *
 * Serves `earlyPreferencesScript` as a same-origin file under `assets/`, and loads it from a
 * classic `<script>` at the start of `<head>`: it runs before the first paint, which a module
 * script does not wait for. A file rather than inline code, because both apps' content
 * policy allows only `script-src 'self'`. Its name carries a hash of its content, so the web
 * Worker can cache it like every other asset and an update is never served stale.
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
  transformIndexHtml(): Array<{ tag: "script"; attrs: { src: string }; injectTo: "head-prepend" }>;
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
      server.middlewares.use(`/${fileName}`, (_req, res) => {
        res.setHeader("Content-Type", "text/javascript; charset=utf-8");
        res.end(source);
      });
    },
    generateBundle() {
      this.emitFile({ type: "asset", fileName, source });
    },
    transformIndexHtml() {
      return [{ tag: "script", attrs: { src: `${base}${fileName}` }, injectTo: "head-prepend" }];
    },
  };
}
