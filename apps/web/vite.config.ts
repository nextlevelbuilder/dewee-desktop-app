/// <reference types="vitest/config" />
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { VitePWA } from "vite-plugin-pwa";
import { earlyPreferences } from "../../packages/core/src/early-preferences-plugin";
import { appViewSandbox } from "./dev/app-view-sandbox";

export default defineConfig({
  build: { target: "es2022" },
  plugins: [
    react(),
    // Stored theme, density, motion and language on <html> before the first paint.
    earlyPreferences(),
    appViewSandbox(),
    VitePWA({
      // The app registers the worker itself (src/pwa.ts) and asks before activating an update.
      registerType: "prompt",
      injectRegister: false,
      // The glob below already precaches every icon; listing them again duplicates entries.
      includeManifestIcons: false,
      manifest: {
        name: "Dewee Chat",
        short_name: "Dewee",
        description: "Your team and its agents, one room.",
        theme_color: "#5b4ee0",
        background_color: "#f7f6fc",
        display: "standalone",
        start_url: "/",
        icons: [
          { src: "/favicon.svg", sizes: "any", type: "image/svg+xml", purpose: "any" },
          { src: "/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
          { src: "/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
          { src: "/icon-maskable-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
        ],
      },
      // Our own service worker (src/sw.ts): every page navigation reaches the network before
      // the precache is consulted, so each page has the Worker's current content policy;
      // offline, the precached shell is used with frames off (src/pwa-navigation.ts).
      strategies: "injectManifest",
      srcDir: "src",
      filename: "sw.ts",
      // Cache only the public app shell (including the self-hosted fonts); never API
      // responses or user content.
      injectManifest: {
        globPatterns: ["**/*.{js,css,html,svg,png,woff2}"],
      },
    }),
  ],
  server: { port: 5173, strictPort: true },
  // Tests read the web app's own stylesheets with `?raw`; Vitest otherwise replaces CSS with an
  // empty module. The shared stylesheets stay out of the test DOM.
  test: { css: { include: [/\/apps\/web\/src\/.+\.css/] } },
});
