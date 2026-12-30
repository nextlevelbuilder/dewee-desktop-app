import { defineConfig } from "vitest/config";

// For a run started at the repository root (`vitest run <file>`); packages keep their own config.
// Stylesheet text imported with `?raw` keeps its content, as in `packages/app-core`, so tests
// that read design tokens see them from here too. The web app's own stylesheets are loaded as
// well, as in `apps/web`, whose tests read the rules the page applies.
export default defineConfig({ test: { css: { include: [/\.css\?raw$/, /\/apps\/web\/src\/.+\.css/] } } });
