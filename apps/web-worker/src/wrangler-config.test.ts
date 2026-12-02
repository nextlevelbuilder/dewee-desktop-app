import { describe, expect, it } from "vitest";
import wranglerText from "../wrangler.jsonc?raw";
import { resolveConfig, type WorkerVars } from "./config";
import { ISSUER, SECRET } from "./test-harness";

/** Parses JSON with `//` and block comments, leaving comment markers inside strings alone. */
function parseJsonc(text: string): unknown {
  let out = "";
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      out += c;
      if (c === "\\") out += text[++i] ?? "";
      else if (c === '"') inString = false;
    } else if (c === '"') {
      inString = true;
      out += c;
    } else if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      out += "\n";
    } else if (c === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      if (end < 0) throw new Error("unterminated block comment");
      i = end + 1;
    } else {
      out += c;
    }
  }
  return JSON.parse(out);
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
function signInOf(env: WranglerEnv, secrets: Partial<WorkerVars>) {
  return resolveConfig({ ...env.vars, ...secrets })?.signIn;
}

describe("wrangler.jsonc sign-in switch per environment", () => {
  it("names the environments it pins", () => {
    expect(local.name).toBe("dewee-chat-web-local");
    expect(staging.name).toBe("dewee-chat-web-staging");
    expect(production.name).toBe("dewee-chat-web");
    expect(Object.keys(config.env).sort()).toEqual(["production", "staging"]);
  });

  it("offers sign-in on staging once both secrets are set", () => {
    expect(staging.vars.DEWEE_CHAT_SIGN_IN_ENABLED).toBe("1");
    expect(signInOf(staging, SECRETS)).toEqual({ available: true, issuer: ISSUER, clientSecret: SECRET });
  });

  it("keeps staging unavailable while a secret is missing or malformed", () => {
    expect(signInOf(staging, {})).toEqual({ available: false, reason: "not_configured" });
    expect(signInOf(staging, { DEWEE_ISSUER: ISSUER })).toEqual({ available: false, reason: "not_configured" });
    expect(signInOf(staging, { DEWEE_CHAT_WEB_CLIENT_SECRET: SECRET })).toEqual({
      available: false,
      reason: "not_configured",
    });
    expect(signInOf(staging, { ...SECRETS, DEWEE_CHAT_WEB_CLIENT_SECRET: `${SECRET}\n` })).toEqual({
      available: false,
      reason: "not_configured",
    });
  });

  it("keeps production and local development dark even with both secrets set", () => {
    expect(production.vars.DEWEE_CHAT_SIGN_IN_ENABLED).toBe("0");
    expect(local.vars.DEWEE_CHAT_SIGN_IN_ENABLED).toBe("0");
    expect(signInOf(production, SECRETS)).toEqual({ available: false, reason: "disabled" });
    expect(signInOf(local, SECRETS)).toEqual({ available: false, reason: "disabled" });
  });

  it("never commits the issuer or the client secret as a variable", () => {
    for (const env of [local, staging, production]) {
      expect(Object.keys(env.vars)).not.toContain("DEWEE_ISSUER");
      expect(Object.keys(env.vars)).not.toContain("DEWEE_CHAT_WEB_CLIENT_SECRET");
    }
  });
});
