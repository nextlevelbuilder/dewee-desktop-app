import { defineConfig } from "vitest/config";

// Process CSS in tests so stylesheet sources imported with `?raw` keep their text
// (the font CDN guard reads them); otherwise Vitest replaces CSS with an empty module.
export default defineConfig({ test: { css: true } });
