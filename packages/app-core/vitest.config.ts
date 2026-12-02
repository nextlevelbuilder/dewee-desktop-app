import { defineConfig } from "vitest/config";

// Stylesheet text imported with `?raw` keeps its content so tests can check which design
// tokens a rule reads. Plain side-effect CSS imports stay empty, as before, so no styles
// are injected into the jsdom documents of other tests.
export default defineConfig({ test: { css: { include: [/\.css\?raw$/] } } });
