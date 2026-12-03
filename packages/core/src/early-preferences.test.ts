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

  // The script and the store share one reader, so the matrix above cannot catch a looser
  // validation: these pin what each stored value must give.
  it.each([
    ["invalid values", JSON.stringify({ theme: "sepia", density: "tiny", locale: "fr", ornaments: "no", reduceMotion: 1 })],
    ["values of the wrong type", JSON.stringify({ theme: 1, density: true, locale: null, ornaments: 0, reduceMotion: "yes" })],
    ["unparsable storage", "{bad json"],
    ["a stored array", "[]"],
    ["nothing stored", null],
  ])("gives the defaults for %s: System, Comfortable, the browser's language, ornaments on, system motion", (_label, raw) => {
    for (const [dark, theme] of [
      [false, "light"],
      [true, "dark"],
    ] as const) {
      const { win, root } = fakeWindow(raw, { dark, languages: ["vi-VN"] });
      runScript(win);
      expect(onRoot(root)).toEqual({ theme, lang: "vi", density: "comfortable", ornaments: "on", motion: "system" });
    }
  });

  it("keeps each valid stored value", () => {
    const stored = JSON.stringify({ theme: "light", density: "compact", locale: "en", ornaments: false, reduceMotion: true });
    const { win, root } = fakeWindow(stored, { dark: true, languages: ["vi-VN"] });
    runScript(win);
    expect(onRoot(root)).toEqual({ theme: "light", lang: "en", density: "compact", ornaments: "off", motion: "reduce" });
  });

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
    for (const win of [{}, null, { document: null }]) expect(() => runScript(win)).not.toThrow();
  });

  it("gives the defaults on a window without storage or media queries", () => {
    const root: Root = { dataset: {}, lang: "" };
    runScript({ document: { documentElement: root } });
    expect(onRoot(root)).toEqual({ theme: "light", lang: "en", density: "comfortable", ornaments: "on", motion: "system" });
  });

  it("gives the defaults when storage and media queries both throw", () => {
    const root: Root = { dataset: {}, lang: "" };
    const win = {
      get localStorage(): never {
        throw new Error("SecurityError");
      },
      matchMedia: () => {
        throw new Error("unsupported");
      },
      document: { documentElement: root },
    };
    expect(() => runScript(win)).not.toThrow();
    expect(onRoot(root)).toEqual({ theme: "light", lang: "en", density: "comfortable", ornaments: "on", motion: "system" });
  });

  it("still applies the stored values when media queries throw", () => {
    const { win, root } = fakeWindow(JSON.stringify({ theme: "dark", density: "compact" }));
    win.matchMedia = () => {
      throw new Error("unsupported");
    };
    runScript(win);
    expect(root.dataset).toMatchObject({ theme: "dark", density: "compact" });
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

const PAGE = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>Dewee</title>
    <script type="module" src="/src/main.tsx"></script>
  </head>
  <body></body>
</html>`;

/** The plugin as each app's config sets it up, with what its build emits and its dev server serves. */
function setUp(base: string) {
  const plugin = earlyPreferences();
  plugin.configResolved({ base });
  const emitted: Array<{ fileName: string; source: string }> = [];
  plugin.generateBundle.call({
    emitFile: (f) => {
      emitted.push(f);
      return f.fileName;
    },
  });
  type Handle = (req: unknown, res: { setHeader(n: string, v: string): void; end(b: string): void }) => void;
  const routes = new Map<string, Handle>();
  plugin.configureServer({ middlewares: { use: (path, handle) => routes.set(path, handle) } });
  const src = /<script src="([^"]+)"><\/script>/.exec(plugin.transformIndexHtml(PAGE))?.[1];
  return { plugin, emitted, routes, src };
}

describe("start-up script in the page", () => {
  it("loads it from a classic script right after <meta charset>, from a file the build emits", () => {
    const { plugin, emitted } = setUp("/");
    const html = plugin.transformIndexHtml(PAGE);
    // No type="module", defer or async: those run after the first paint.
    expect(html).toContain(`<meta charset="utf-8" />\n    <script src="/${emitted[0]?.fileName}"></script>\n    <title>`);
    expect(html.match(/<script /g)).toHaveLength(2);
    expect(emitted).toHaveLength(1);
    expect(emitted[0]?.fileName).toMatch(/^assets\/early-preferences-[0-9a-f]{8}\.js$/);
    expect(emitted[0]?.source).toBe(earlyPreferencesScript());
  });

  it("ignores commented-out tags when placing it", () => {
    const { plugin, src } = setUp("/");
    const page = `<!doctype html>
<!-- <head><meta charset="latin1"></head> -->
<html>
  <head>
    <!-- <meta charset="utf-16" /> -->
    <meta charset="utf-8" />
    <title>Dewee</title>
  </head>
</html>`;
    const html = plugin.transformIndexHtml(page);
    expect(html).toContain(`<meta charset="utf-8" />
    <script src="${src}"></script>
    <title>`);
    expect(html.match(/<script /g)).toHaveLength(1);
    // With only a commented-out charset, right after the real <head>.
    expect(plugin.transformIndexHtml(`<html><!-- <head> --><head><!-- <meta charset="x"> --><title>x</title></head></html>`)).toBe(
      `<html><!-- <head> --><head>
    <script src="${src}"></script><!-- <meta charset="x"> --><title>x</title></head></html>`,
    );
  });

  it("puts it at the start of <head>, or of the page, when there is no charset", () => {
    const { plugin, src } = setUp("/");
    expect(plugin.transformIndexHtml('<html><head lang="en"><title>x</title></head></html>')).toBe(
      `<html><head lang="en">\n    <script src="${src}"></script><title>x</title></head></html>`,
    );
    expect(plugin.transformIndexHtml("<p>x</p>")).toBe(`<script src="${src}"></script>\n<p>x</p>`);
  });

  for (const base of ["/", "/app/"]) {
    it(`serves the same file from the development server at the path the page asks for (base ${base})`, () => {
      const { routes, src } = setUp(base);
      expect(src?.startsWith(`${base}assets/early-preferences-`)).toBe(true);
      const handle = routes.get(src ?? "");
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
  }
});
