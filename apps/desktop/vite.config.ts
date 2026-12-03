import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { earlyPreferences } from "../../packages/core/src/early-preferences-plugin";

// Tauri expects a fixed dev port and serves the built files from dist.
export default defineConfig({
  // Stored theme, density, motion and language on <html> before the first paint.
  plugins: [react(), earlyPreferences()],
  clearScreen: false,
  server: { port: 1420, strictPort: true },
  envPrefix: ["VITE_", "TAURI_ENV_"],
  build: { target: "es2022", sourcemap: false },
});
