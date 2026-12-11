import { describe, expect, it } from "vitest";
import { lockedServer, parseManagedServer, presetServer } from "./managed-server";

const FACTS = { restoreSkipped: null, excludedAccounts: [], log: null, pinNotEnforced: false };
const CORP = { origin: "https://chat.corp.example:8443", host: "chat.corp.example:8443", cloud: false };

describe("parseManagedServer", () => {
  it("reads each state the host sends", () => {
    expect(parseManagedServer({ state: "absent", ...FACTS })).toEqual({ state: "absent", ...FACTS });
    const locked = parseManagedServer({ state: "set", server: CORP, locked: true, ...FACTS, excludedAccounts: ["a1"] });
    expect(locked).toEqual({ state: "set", server: CORP, locked: true, ...FACTS, excludedAccounts: ["a1"] });
    expect(lockedServer(locked ?? undefined)).toEqual(CORP);
    const open = parseManagedServer({ state: "set", server: CORP, locked: false, ...FACTS });
    expect(lockedServer(open ?? undefined)).toBeNull();
    expect(presetServer(open ?? undefined)).toEqual(CORP);
    const invalid = parseManagedServer({
      state: "invalid",
      source: "/etc/dewee/desktop-policy.json",
      problems: ['unknown setting "LockSever"'],
      ...FACTS,
      restoreSkipped: "https://other.example",
      log: "/home/me/.local/share/sh.dewee.desktop/logs/desktop.log",
    });
    expect(invalid?.state).toBe("invalid");
    expect(lockedServer(invalid ?? undefined)).toBeNull();
    expect(presetServer(invalid ?? undefined)).toBeNull();
  });

  it("reads that the organization's pin is not enforced only from a literal true", () => {
    const set = { state: "set", server: CORP, locked: true, ...FACTS };
    expect(parseManagedServer({ ...set, pinNotEnforced: true })?.pinNotEnforced).toBe(true);
    expect(parseManagedServer({ ...set, pinNotEnforced: "yes" })?.pinNotEnforced).toBe(false);
    const { pinNotEnforced: _, ...older } = set;
    expect(parseManagedServer(older)?.pinNotEnforced).toBe(false);
  });

  it("reads an internationalized host in Unicode as its punycode origin's", () => {
    const server = { origin: "https://xn--bcher-kva.example:8443", host: "bücher.example:8443", cloud: false };
    expect(presetServer(parseManagedServer({ state: "set", server, locked: true, ...FACTS }) ?? undefined)).toEqual(server);
    const other = { ...server, host: "bucher.example:8443" };
    expect(parseManagedServer({ state: "set", server: other, locked: true, ...FACTS })).toBeNull();
  });

  it.each<[string, unknown]>([
    ["nothing", null],
    ["a string", "absent"],
    ["an unknown state", { state: "open", ...FACTS }],
    ["a lock that is not a flag", { state: "set", server: CORP, locked: "yes", ...FACTS }],
    ["a server over http", { state: "set", server: { ...CORP, origin: "http://chat.corp.example:8443" }, locked: true, ...FACTS }],
    ["a server with a path", { state: "set", server: { ...CORP, origin: "https://chat.corp.example:8443/x" }, locked: true, ...FACTS }],
    ["a host that is not the origin's", { state: "set", server: { ...CORP, host: "evil.example" }, locked: true, ...FACTS }],
    ["a host with a path", { state: "set", server: { ...CORP, host: "chat.corp.example:8443/x" }, locked: true, ...FACTS }],
    ["problems that are not text", { state: "invalid", source: "x", problems: [1], ...FACTS }],
    ["no excluded list", { state: "absent", restoreSkipped: null, log: null }],
    ["a skipped server that is not text", { state: "absent", ...FACTS, restoreSkipped: 1 }],
  ])("refuses %s", (_name, value) => {
    expect(parseManagedServer(value)).toBeNull();
  });
});
