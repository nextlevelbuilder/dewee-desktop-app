import { readFileSync } from "node:fs";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    {
      // HTML files import as text, as wrangler's default `Text` module rule bundles them.
      name: "html-as-text",
      enforce: "pre",
      load(id) {
        if (!id.endsWith(".html")) return null;
        return `export default ${JSON.stringify(readFileSync(id, "utf8"))};`;
      },
    },
  ],
});
