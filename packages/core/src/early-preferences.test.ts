import { describe, expect, it } from "vitest";
import { type DocumentPreferences, type EarlyWindow, earlyPreferencesScript, PREFERENCES_KEY } from "./early-preferences";
import { earlyPreferences } from "./early-preferences-plugin";
import { createPreferences, detectLocale, documentPreferences } from "./preferences";

interface Root {
  dataset: Record<string, string | undefined>;
  lang: string;
}

/** A window as the start-up script sees it; `raw` is what storage holds, or a read that throws. */
function fakeWindow(raw: string | null | Error, opts: { dark?: boolean; languages?: string[] } = {}) {
  const root: Root = { dataset: {}, lang: "" };
  const win = {
    localStorage: {
      getItem: (key: string) => {
        if (raw instanceof Error) throw raw;
        return key === PREFERENCES_KEY ? raw : null;
      },
    },
    navigator: { languages: opts.languages ?? ["en-US"] },
    matchMedia: (query: string) => ({ matches: query === "(prefers-color-scheme: dark)" && !!opts.dark }),
    document: { documentElement: root },
  };
  return { win, root };
}

/** Runs the exact script the apps load, against `win` as its `window`. */
function runScript(win: unknown): void {
  new Function("window", earlyPreferencesScript())(win);
}

const onRoot = (root: Root): DocumentPreferences => ({
  theme: root.dataset.theme as DocumentPreferences["theme"],
  lang: root.lang as DocumentPreferences["lang"],
  density: root.dataset.density as DocumentPreferences["density"],
  ornaments: root.dataset.ornaments as DocumentPreferences["ornaments"],
  motion: root.dataset.motion as DocumentPreferences["motion"],
});

/** What the running app puts on the root for the same storage and system settings. */
function fromStore(raw: string | null | Error, dark: boolean, languages: string[]): DocumentPreferences {
  const storage = {
    get: (key: string) => {
      if (raw instanceof Error) throw raw;
      return key === PREFERENCES_KEY ? raw : null;
    },
    set: () => {},
  };
  return documentPreferences(createPreferences(storage, detectLocale(languages)).getState(), dark);
}

const STORED: Array<[string, string | null | Error]> = [
  ["Lamplight and Compact", JSON.stringify({ theme: "dark", density: "compact", locale: "vi", ornaments: false, reduceMotion: true })],
  ["light theme", JSON.stringify({ theme: "light", density: "comfortable", locale: "en" })],
  ["System theme", JSON.stringify({ theme: "system", density: "compact" })],
  ["invalid values", JSON.stringify({ theme: "sepia", density: "tiny", locale: "fr", ornaments: "no", reduceMotion: 1 })],
  ["unparsable storage", "{bad json"],
  ["a stored null", "null"],
  ["nothing stored", null],
  ["unreadable storage", new Error("SecurityError")],
];

describe("stored preferences before the first paint", () => {
  for (const [label, raw] of STORED) {
    for (const dark of [false, true]) {
      for (const languages of [["en-US"], ["vi-VN"]]) {
        it(`puts what the app resolves on the root: ${label}, system ${dark ? "dark" : "light"}, ${languages[0]}`, () => {
          const { win, root } = fakeWindow(raw, { dark, languages });
          runScript(win);
          expect(onRoot(root)).toEqual(fromStore(raw, dark, languages));
        });
      }
    }
  }

  it("uses dark tokens and Compact spacing for Lamplight and Compact, whatever the system asks", () => {
    const { win, root } = fakeWindow(JSON.stringify({ theme: "dark", density: "compact" }), { dark: false });
    runScript(win);
    expect(root.dataset).toMatchObject({ theme: "dark", density: "compact" });
  });

  it("follows prefers-color-scheme for System", () => {
    const stored = JSON.stringify({ theme: "system" });
    const dark = fakeWindow(stored, { dark: true });
    runScript(dark.win);
    expect(dark.root.dataset.theme).toBe("dark");
    const light = fakeWindow(stored, { dark: false });
    runScript(light.win);
    expect(light.root.dataset.theme).toBe("light");
  });

  it("falls back to the defaults when storage cannot be read", () => {
    const { win, root } = fakeWindow(new Error("SecurityError"), { languages: ["vi"] });
    runScript(win);
    expect(onRoot(root)).toEqual({ theme: "light", lang: "vi", density: "comfortable", ornaments: "on", motion: "system" });
  });

  it("never throws, whatever the window lacks", () => {
    const root: Root = { dataset: {}, lang: "" };
    const windows: unknown[] = [
      { document: { documentElement: root } },
      {
        get localStorage(): never {
          throw new Error("SecurityError");
        },
        matchMedia: () => {
          throw new Error("unsupported");
        },
        document: { documentElement: root },
      },
      {},
      null,
    ];
    for (const win of windows) expect(() => runScript(win)).not.toThrow();
    // Without storage or media queries, the defaults.
    expect(root.dataset).toMatchObject({ theme: "light", density: "comfortable" });
  });

  it("reads only the preferences key", () => {
    const read: string[] = [];
    const win: EarlyWindow = {
      localStorage: {
        getItem: (key) => {
          read.push(key);
          return null;
        },
      },
      document: { documentElement: { dataset: {}, lang: "" } as never },
    };
    runScript(win);
    expect(read).toEqual([PREFERENCES_KEY]);
  });
});

describe("start-up script in the page", () => {
  it("loads it from a classic script at the start of <head>, from a file the build emits", () => {
    const plugin = earlyPreferences();
    plugin.configResolved({ base: "/" });
    const emitted: Array<{ fileName: string; source: string }> = [];
    plugin.generateBundle.call({
      emitFile: (f) => {
        emitted.push(f);
        return f.fileName;
      },
    });
    const [tag] = plugin.transformIndexHtml();
    // No type="module", defer or async: those run after the first paint.
    expect(tag).toEqual({ tag: "script", attrs: { src: `/${emitted[0]?.fileName}` }, injectTo: "head-prepend" });
    expect(emitted).toHaveLength(1);
    expect(emitted[0]?.fileName).toMatch(/^assets\/early-preferences-[0-9a-f]{8}\.js$/);
    expect(emitted[0]?.source).toBe(earlyPreferencesScript());
  });

  it("serves the same file from the development server", () => {
    const plugin = earlyPreferences();
    plugin.configResolved({ base: "/" });
    const routes = new Map<string, (req: unknown, res: { setHeader(n: string, v: string): void; end(b: string): void }) => void>();
    plugin.configureServer({ middlewares: { use: (path, handle) => routes.set(path, handle) } });
    const [tag] = plugin.transformIndexHtml();
    const handle = routes.get(tag?.attrs.src ?? "");
    expect(handle).toBeTypeOf("function");
    const headers: Record<string, string> = {};
    let body = "";
    handle?.(
      {},
      {
        setHeader: (n, v) => {
          headers[n] = v;
        },
        end: (b) => {
          body = b;
        },
      },
    );
    expect(headers["Content-Type"]).toMatch(/^text\/javascript/);
    expect(body).toBe(earlyPreferencesScript());
  });

  it("follows the app's base path", () => {
    const plugin = earlyPreferences();
    plugin.configResolved({ base: "/app/" });
    expect(plugin.transformIndexHtml()[0]?.attrs.src).toMatch(/^\/app\/assets\/early-preferences-/);
  });
});
