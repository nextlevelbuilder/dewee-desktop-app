import { beforeEach, describe, expect, it, vi } from "vitest";

/** Every Workbox call the service worker makes, in order. */
const calls = vi.hoisted(() => [] as { name: string; args: unknown[] }[]);
const repair = vi.hoisted(() => ({ restoreMissingEntries: vi.fn(async (_precache: unknown) => [] as string[]) }));

vi.mock("workbox-precaching", () => {
  class PrecacheController {
    addToCacheList(entries: unknown) {
      calls.push({ name: "addToCacheList", args: [entries] });
    }
    install(event: unknown) {
      calls.push({ name: "install", args: [event] });
      return Promise.resolve();
    }
    activate(event: unknown) {
      calls.push({ name: "activate", args: [event] });
      return Promise.resolve();
    }
    getCacheKeyForURL(url: string) {
      return url === "https://chat.example/assets/index-NEW.js" ? `${url}?k` : undefined;
    }
    getURLsToCacheKeys() {
      return new Map(
        [
          "https://chat.example/index.html",
          "https://chat.example/assets/index-NEW.js",
          "https://chat.example/favicon.svg",
          "https://chat.example/assets/app-NEW.css",
          "https://chat.example/icons/icon(1).png",
          "https://chat.example/icons/a:b+(c)*{d}.png",
          "https://chat.example/index.html",
        ].map((url) => [url, `${url}?k`]),
      );
    }
    matchPrecache(url: string) {
      calls.push({ name: "matchPrecache", args: [url] });
      return Promise.resolve(undefined);
    }
  }
  class PrecacheRoute {
    constructor(readonly controller: unknown) {}
  }
  return {
    PrecacheController,
    PrecacheRoute,
    cleanupOutdatedCaches: () => calls.push({ name: "cleanupOutdatedCaches", args: [] }),
  };
});
vi.mock("workbox-routing", () => ({ registerRoute: (...args: unknown[]) => calls.push({ name: "registerRoute", args }) }));
vi.mock("workbox-strategies", () => ({
  NetworkOnly: class {
    constructor(readonly options: { plugins: { handlerDidError: () => Promise<Response | undefined> }[] }) {}
  },
}));
vi.mock("./precache-repair", () => repair);

const MANIFEST = [{ url: "index.html", revision: "r1" }];
let listeners: Record<string, (event: unknown) => void>;
const skipWaiting = vi.fn(async () => {});

/**
 * Whether a string `urlPattern` (a path with `*` wildcards, `\`-escaped characters and plain
 * `{…}` groups, as the worker writes them) matches `url` as the browser reads it: resolved
 * against the worker's URL, so only that origin. (The URLPattern global is not in every Node
 * version this repository supports; where it is, the test also checks against it.)
 */
function routedByPathPattern(pattern: string, url: string): boolean {
  const base = new URL("https://chat.example/sw.js");
  const target = new URL(url);
  const source = pattern.replace(
    /\\(.)|(\*)|([{}])|([.+?^$()|[\]\\/])/g,
    (_all, escaped?: string, star?: string, group?: string, special?: string) =>
      star ? ".*" : group ? (group === "{" ? "(?:" : ")") : `\\${escaped ?? special}`,
  );
  return target.origin === base.origin && new RegExp(`^${source}$`).test(target.pathname);
}

/** The URLPattern global where this Node version has it (Node 24 does, Node 22 does not). */
type PatternConstructor = new (input: string, baseURL: string) => { test(url: string): boolean };
const RealURLPattern = (globalThis as { URLPattern?: PatternConstructor }).URLPattern;

type Rule = { condition: { urlPattern?: string; requestMode?: string }; source: string };

/** The source of the first rule that takes a request, as the browser picks it, or null when none does. */
function routeFor(rules: Rule[], url: string, mode = "cors"): string | null {
  const rule = rules.find(({ condition }) =>
    condition.requestMode !== undefined ? condition.requestMode === mode : routedByPathPattern(condition.urlPattern ?? "", url),
  );
  return rule?.source ?? null;
}

/** An install or activate event that collects what the worker waits on. */
function extendable() {
  const pending: Promise<unknown>[] = [];
  return { pending, waitUntil: (p: Promise<unknown>) => pending.push(p) };
}

beforeEach(async () => {
  calls.length = 0;
  listeners = {};
  skipWaiting.mockClear();
  repair.restoreMissingEntries.mockClear();
  vi.stubGlobal("self", {
    __WB_MANIFEST: MANIFEST,
    skipWaiting,
    location: { href: "https://chat.example/sw.js" },
    addEventListener: (type: string, listener: (event: unknown) => void) => {
      listeners[type] = listener;
    },
  });
  vi.resetModules();
  await import("./sw");
});

describe("the service worker", () => {
  it("registers the navigation route before the precache route, so every navigation reaches the network first", async () => {
    const { isAppNavigation } = await import("./pwa-navigation");
    expect(calls.map((c) => c.name)).toEqual(["addToCacheList", "registerRoute", "registerRoute", "cleanupOutdatedCaches"]);
    expect(calls[0]?.args).toEqual([MANIFEST]);
    const [match, strategy] = calls[1]?.args ?? [];
    expect(match).toBe(isAppNavigation);
    expect(strategy).toBeTruthy();
    expect((calls[2]?.args[0] as object | undefined)?.constructor.name).toBe("PrecacheRoute");
  });

  it("answers a failed navigation with the shell from its own precache", async () => {
    const strategy = calls[1]?.args[1] as { options: { plugins: { handlerDidError: () => Promise<Response | undefined> }[] } };
    await strategy.options.plugins[0]?.handlerDidError();
    expect(calls.at(-1)).toEqual({ name: "matchPrecache", args: ["index.html"] });
  });

  it("precaches on install, and puts back missing entries only after Workbox's activate cleanup", async () => {
    const install = extendable();
    listeners.install?.(install);
    await Promise.all(install.pending);
    expect(calls.at(-1)?.name).toBe("install");

    let cleanupDone = false;
    repair.restoreMissingEntries.mockImplementationOnce(async () => {
      // The repair must see the cache as Workbox's cleanup left it.
      expect(cleanupDone).toBe(true);
      return [];
    });
    const activate = extendable();
    listeners.activate?.(activate);
    cleanupDone = calls.at(-1)?.name === "activate";
    await Promise.all(activate.pending);
    expect(repair.restoreMissingEntries).toHaveBeenCalledTimes(1);
    expect(activate.pending).toHaveLength(1);
  });

  it("routes only navigations and precached files to itself where the browser routes requests, and never fails the install over it", async () => {
    const addRoutes = vi.fn(async (_rules: unknown) => {});
    const install = { ...extendable(), addRoutes };
    listeners.install?.(install);
    await Promise.all(install.pending);
    expect(addRoutes).toHaveBeenCalledTimes(1);
    // String patterns, so the browser resolves them against the worker's own URL (same origin).
    expect(addRoutes.mock.calls[0]?.[0]).toEqual([
      { condition: { urlPattern: "/bff/*" }, source: "network" },
      { condition: { requestMode: "navigate" }, source: "fetch-event" },
      { condition: { urlPattern: "/assets/*" }, source: "cache" },
      { condition: { urlPattern: "/index.html" }, source: "fetch-event" },
      { condition: { urlPattern: "/favicon.svg" }, source: "fetch-event" },
      { condition: { urlPattern: "/icons/icon\\(1\\).png" }, source: "fetch-event" },
      // A `:` is escaped inside a group, the one form the pattern string parser accepts.
      { condition: { urlPattern: "/icons/a{\\:}b\\+\\(c\\)\\*%7Bd%7D.png" }, source: "fetch-event" },
      { condition: { urlPattern: "/*" }, source: "network" },
    ]);
    const rules = (addRoutes.mock.calls[0]?.[0] ?? []) as Rule[];
    const cases: [string, string, string | null][] = [
      // The BFF, sign-in pages included, straight to the network.
      ["https://chat.example/bff/auth/login", "navigate", "network"],
      ["https://chat.example/bff/auth/callback?code=c&state=s", "navigate", "network"],
      // Other navigations, so a failed one gets the offline shell.
      ["https://chat.example/", "navigate", "fetch-event"],
      ["https://chat.example/inbox", "navigate", "fetch-event"],
      // Hashed build files from Cache Storage, held or not.
      ["https://chat.example/assets/index-NEW.js", "cors", "cache"],
      ["https://chat.example/assets/missing.js", "no-cors", "cache"],
      // The other precached files, exactly.
      ["https://chat.example/index.html", "cors", "fetch-event"],
      ["https://chat.example/favicon.svg", "no-cors", "fetch-event"],
      ["https://chat.example/icons/icon(1).png", "no-cors", "fetch-event"],
      ["https://chat.example/icons/a:b+(c)*{d}.png", "no-cors", "fetch-event"],
      // Everything else on this origin, straight to the network.
      ["https://chat.example/bff/session", "cors", "network"],
      ["https://chat.example/bff/api/workspaces/w1/chat/stream", "cors", "network"],
      ["https://chat.example/favicon.svgx", "cors", "network"],
      ["https://chat.example/icons/icon1.png", "cors", "network"],
      ["https://chat.example/icons/a:bb(c)*{d}.png", "cors", "network"],
      // A bare `:b` would be a named group and match this one.
      ["https://chat.example/icons/aZZ+(c)*{d}.png", "cors", "network"],
      ["https://chat.example/assetsx/a.js", "cors", "network"],
      // Another origin: no rule, so the fetch listener sees it as before.
      ["https://other.example/assets/index-NEW.js", "cors", null],
    ];
    for (const [url, mode, source] of cases) expect(routeFor(rules, url, mode), `${mode} ${url}`).toBe(source);
    // Where Node has URLPattern, the browser's own parser takes every pattern and agrees.
    if (RealURLPattern) {
      const real = (pattern: string, url: string) => new RealURLPattern(pattern, "https://chat.example/sw.js").test(url);
      const patterns = rules.flatMap(({ condition }) => (condition.urlPattern === undefined ? [] : [condition.urlPattern]));
      for (const pattern of patterns) expect(() => real(pattern, "https://chat.example/"), pattern).not.toThrow();
      for (const [url] of cases) {
        for (const pattern of patterns) expect(real(pattern, url), `${pattern} on ${url}`).toBe(routedByPathPattern(pattern, url));
      }
    }

    // A browser that refuses the rule, or throws, still installs with its precache.
    for (const refuse of [
      async () => Promise.reject(new TypeError("bad rule")),
      () => {
        throw new TypeError("bad rule");
      },
    ]) {
      const refused = { ...extendable(), addRoutes: vi.fn(refuse) };
      listeners.install?.(refused);
      await expect(Promise.all(refused.pending)).resolves.toBeTruthy();
      expect(calls.at(-1)?.name).toBe("install");
    }
    // A browser without the API installs as before.
    const plain = extendable();
    listeners.install?.(plain);
    await expect(Promise.all(plain.pending)).resolves.toBeTruthy();
  });

  it("lists the entries it put back in a development build", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    repair.restoreMissingEntries.mockResolvedValueOnce(["https://chat.example/index.html"]);
    const activate = extendable();
    listeners.activate?.(activate);
    await Promise.all(activate.pending);
    expect(import.meta.env.DEV).toBe(true);
    expect(info).toHaveBeenCalledWith("[sw] restored precache entries", ["https://chat.example/index.html"]);
    info.mockClear();
    const quiet = extendable();
    listeners.activate?.(quiet);
    await Promise.all(quiet.pending);
    expect(info).not.toHaveBeenCalled();
    info.mockRestore();
  });

  it("activates a waiting update only when the page sends SKIP_WAITING", () => {
    listeners.message?.({ data: { type: "OTHER" } });
    expect(skipWaiting).not.toHaveBeenCalled();
    listeners.message?.({ data: { type: "SKIP_WAITING" } });
    expect(skipWaiting).toHaveBeenCalledTimes(1);
    listeners.message?.({ data: null });
    listeners.message?.({ data: "SKIP_WAITING" });
    expect(skipWaiting).toHaveBeenCalledTimes(1);
  });

  it("tells a page whether it precaches a URL, on the port the page sent, without activating", () => {
    const ask = (url: unknown) => {
      const port = { postMessage: vi.fn() };
      listeners.message?.({ data: { type: "PRECACHES", url }, ports: [port] });
      return port.postMessage.mock.calls;
    };
    expect(ask("/assets/index-NEW.js")).toEqual([[true]]);
    expect(ask("/assets/index-OLD.js")).toEqual([[false]]);
    expect(ask("http://[bad")).toEqual([[false]]);
    // Not a question it answers: no URL.
    expect(ask(42)).toEqual([]);
    // No port: nothing to answer on, and nothing breaks.
    listeners.message?.({ data: { type: "PRECACHES", url: "/assets/index-NEW.js" }, ports: [] });
    expect(skipWaiting).not.toHaveBeenCalled();
  });
});
