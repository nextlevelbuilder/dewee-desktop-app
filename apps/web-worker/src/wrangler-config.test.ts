import { describe, expect, it } from "vitest";
import wranglerText from "../wrangler.jsonc?raw";
import { resolveConfig, type WorkerVars } from "./config";
import { ISSUER, SECRET } from "./test-harness";

/** Copies `text`, calling `outside` for each character that is not inside a JSON string. */
function scan(text: string, outside: (i: number) => { skipTo: number; emit: string } | null): string {
  let out = "";
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      out += c;
      if (c === "\\") out += text[++i] ?? "";
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') {
      inString = true;
      out += c;
      continue;
    }
    const replaced = outside(i);
    if (replaced) {
      out += replaced.emit;
      i = replaced.skipTo;
    } else {
      out += c;
    }
  }
  return out;
}

/**
 * Parses JSONC as wrangler reads it: `//` and block comments, and a trailing comma before `}`
 * or `]`. Comment markers and commas inside strings are left alone. Anything else that is not
 * JSON (a doubled comma, a comma alone in an object) still throws.
 */
function parseJsonc(text: string): unknown {
  const noComments = scan(text, (i) => {
    if (text[i] === "/" && text[i + 1] === "/") {
      const end = text.indexOf("\n", i);
      return { skipTo: end < 0 ? text.length : end - 1, emit: "" };
    }
    if (text[i] === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      if (end < 0) throw new Error("unterminated block comment");
      return { skipTo: end + 1, emit: " " };
    }
    return null;
  });
  const significant = (from: number, step: 1 | -1) => {
    let at = from;
    while (/\s/.test(noComments[at] ?? "")) at += step;
    return noComments[at];
  };
  // Only a comma that ends a value: `{ , }` and `[1,,]` stay invalid.
  const noTrailingCommas = scan(noComments, (i) => {
    if (noComments[i] !== ",") return null;
    const close = significant(i + 1, 1);
    const before = significant(i - 1, -1);
    const endsValue = before !== undefined && before !== "{" && before !== "[" && before !== ",";
    return endsValue && (close === "}" || close === "]") ? { skipTo: i, emit: "" } : null;
  });
  return JSON.parse(noTrailingCommas);
}

interface WranglerEnv {
  name: string;
  vars: Record<string, string>;
}
interface WranglerConfig extends WranglerEnv {
  env: Record<string, WranglerEnv>;
}

const config = parseJsonc(wranglerText) as WranglerConfig;

function envOf(name: string): WranglerEnv {
  const env = config.env[name];
  if (!env) throw new Error(`wrangler.jsonc has no env.${name}`);
  return env;
}

const local = config;
const staging = envOf("staging");
const production = envOf("production");
const SECRETS = { DEWEE_ISSUER: ISSUER, DEWEE_CHAT_WEB_CLIENT_SECRET: SECRET };

/** What the Worker of that environment offers, given the committed vars and the secrets it holds. */
function signInOf(vars: Record<string, string>, secrets: Partial<WorkerVars>) {
  return resolveConfig({ ...vars, ...secrets })?.signIn;
}

describe("parseJsonc", () => {
  it("reads comments and trailing commas as wrangler does", () => {
    const text = '{\n  // note\n  "a": [1, 2, /* two */],\n  "b": { "c": "d", },\n}\n';
    expect(parseJsonc(text)).toEqual({ a: [1, 2], b: { c: "d" } });
    expect(parseJsonc('{ "a": 1, // last\n}')).toEqual({ a: 1 });
  });

  it("leaves comment markers and commas inside strings alone", () => {
    expect(parseJsonc('{ "u": "https://x/*y*/", "s": ",}", "q": "\\",]" }')).toEqual({
      u: "https://x/*y*/",
      s: ",}",
      q: '",]',
    });
  });

  it("still refuses what is not JSON", () => {
    expect(() => parseJsonc('{ "a": 1,, }')).toThrow(SyntaxError);
    expect(() => parseJsonc("{ , }")).toThrow(SyntaxError);
    expect(() => parseJsonc("[1,,]")).toThrow(SyntaxError);
    expect(() => parseJsonc('{ "a": 1 /* open')).toThrow("unterminated block comment");
  });
});

describe("wrangler.jsonc sign-in switch per environment", () => {
  it("names the environments it pins", () => {
    expect(local.name).toBe("dewee-chat-web-local");
    expect(staging.name).toBe("dewee-chat-web-staging");
    expect(production.name).toBe("dewee-chat-web");
    expect(Object.keys(config.env).sort()).toEqual(["production", "staging"]);
  });

  it("offers production sign-in on the registered Chat origin with both secrets", () => {
    expect(production.vars.APP_ORIGIN).toBe("https://chat.dewee.sh");
    expect(production.vars.DEWEE_CHAT_SIGN_IN_ENABLED).toBe("1");
    expect(signInOf(production.vars, SECRETS)).toEqual({ available: true, issuer: ISSUER, clientSecret: SECRET });
  });

  it("keeps local development off even with both secrets set", () => {
    expect(local.vars.DEWEE_CHAT_SIGN_IN_ENABLED).toBe("0");
    expect(signInOf(local.vars, SECRETS)).toEqual({ available: false, reason: "disabled" });
  });

  // Staging may hold either value, so a rollback that only sets "0" passes CI.
  it("gives staging a switch value the Worker understands", () => {
    const enabled = staging.vars.DEWEE_CHAT_SIGN_IN_ENABLED;
    expect(["0", "1"]).toContain(enabled);
    expect(signInOf(staging.vars, SECRETS)).toEqual(
      enabled === "1" ? { available: true, issuer: ISSUER, clientSecret: SECRET } : { available: false, reason: "disabled" },
    );
  });

  it.each([staging, production])("refuses sign-in on $name with a missing or malformed secret", ({ vars }) => {
    const on = { ...vars, DEWEE_CHAT_SIGN_IN_ENABLED: "1" };
    const notConfigured = { available: false, reason: "not_configured" };
    expect(signInOf(on, SECRETS)).toEqual({ available: true, issuer: ISSUER, clientSecret: SECRET });
    expect(signInOf(on, {})).toEqual(notConfigured);
    expect(signInOf(on, { DEWEE_ISSUER: ISSUER })).toEqual(notConfigured);
    expect(signInOf(on, { DEWEE_CHAT_WEB_CLIENT_SECRET: SECRET })).toEqual(notConfigured);
    expect(signInOf(on, { ...SECRETS, DEWEE_CHAT_WEB_CLIENT_SECRET: `${SECRET}\n` })).toEqual(notConfigured);
  });

  it("never commits the issuer or the client secret as a variable", () => {
    for (const env of [local, staging, production]) {
      expect(Object.keys(env.vars)).not.toContain("DEWEE_ISSUER");
      expect(Object.keys(env.vars)).not.toContain("DEWEE_CHAT_WEB_CLIENT_SECRET");
    }
  });
});
