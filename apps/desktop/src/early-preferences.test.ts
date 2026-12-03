import { describe, expect, it } from "vitest";
import config from "../vite.config";

/** Plugin names in Vite's `plugins`, which may nest arrays (a plugin factory may return several). */
function pluginNames(option: unknown): unknown[] {
  if (Array.isArray(option)) return option.flatMap(pluginNames);
  return option && typeof option === "object" && "name" in option ? [option.name] : [];
}

describe("stored preferences before the first paint", () => {
  it("loads the start-up script in this app's page", () => {
    expect(pluginNames(config.plugins)).toContain("dewee:early-preferences");
  });
});
