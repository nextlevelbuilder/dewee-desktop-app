import { loadConfigFromFile } from "vite";
import { describe, expect, it } from "vitest";

interface EarlyPlugin {
  name: string;
  configResolved(config: { base: string }): void;
  generateBundle(this: { emitFile(file: { fileName: string; source: string }): string }): void;
}

/** Plugins in Vite's `plugins`, which may nest arrays (a plugin factory may return several). */
function plugins(option: unknown): unknown[] {
  return Array.isArray(option) ? option.flatMap(plugins) : [option];
}

describe("stored preferences before the first paint", () => {
  it("ships a start-up script that applies them, as Vite's own config loader builds it", async () => {
    // Loaded the way `vite build` loads it, so the script is the one the build emits, not a
    // test transform. Found from this file, whatever directory the tests run in. Node's URL
    // helpers are imported by name at run time: this app's sources are typed for the browser.
    const { fileURLToPath } = (await import(["node", "url"].join(":"))) as { fileURLToPath(url: URL): string };
    const configFile = fileURLToPath(new URL("../vite.config.ts", import.meta.url));
    const loaded = await loadConfigFromFile({ command: "build", mode: "production" }, configFile);
    expect(loaded?.path.replaceAll("\\", "/")).toMatch(/apps\/desktop\/vite\.config\.ts$/);
    const plugin = plugins(loaded?.config.plugins).find(
      (p): p is EarlyPlugin => !!p && typeof p === "object" && "name" in p && p.name === "dewee:early-preferences",
    );
    expect(plugin).toBeDefined();
    plugin?.configResolved({ base: "/" });
    let source = "";
    plugin?.generateBundle.call({
      emitFile: (file) => {
        source = file.source;
        return file.fileName;
      },
    });
    const root = { dataset: {} as Record<string, string>, lang: "" };
    const stored = { theme: "dark", density: "compact", locale: "vi", ornaments: false, reduceMotion: true };
    const win = {
      localStorage: { getItem: () => JSON.stringify(stored) },
      navigator: { languages: ["en-US"] },
      matchMedia: () => ({ matches: false }),
      document: { documentElement: root },
    };
    // Run as the page runs it: a script of its own, with `window` its only global, so a helper
    // the config loader injected, or a reference left outside the script, cannot resolve.
    // Imported by name at run time: this app's sources are typed for the browser, without Node.
    const vm = (await import(["node", "vm"].join(":"))) as { runInNewContext(code: string, context: object): unknown };
    vm.runInNewContext(source, { window: win });
    // Every value differs from its default, so each one shows the script read it.
    expect({ ...root.dataset, lang: root.lang }).toEqual({
      theme: "dark",
      density: "compact",
      ornaments: "off",
      motion: "reduce",
      lang: "vi",
    });
  });
});
