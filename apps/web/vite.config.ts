/// <reference types="vitest/config" />
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { VitePWA } from "vite-plugin-pwa";
import { appViewSandbox } from "./dev/app-view-sandbox";
import { isAppNavigation, offlineAppShell } from "./src/pwa-navigation";

export default defineConfig({
  build: { target: "es2022" },
  plugins: [
    react(),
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
      // Cache only the public app shell (including the self-hosted fonts); never API
      // responses or user content. Server-owned paths always reach the network.
      workbox: {
        globPatterns: ["**/*.{js,css,html,svg,png,woff2}"],
        // Page loads reach the network, so each page has the Worker's current content policy;
        // offline, the precached shell is used with frames off (src/pwa-navigation.ts).
        // `/api`, `/api/…` and `/api?…` (likewise auth and bff) never get the app shell.
        navigateFallback: null,
        runtimeCaching: [
          {
            urlPattern: isAppNavigation,
            handler: "NetworkOnly",
            options: { plugins: [{ handlerDidError: offlineAppShell }] },
          },
        ],
      },
    }),
  ],
  server: { port: 5173, strictPort: true },
  // Tests read the web app's own stylesheets with `?raw`; Vitest otherwise replaces CSS with an
  // empty module. The shared stylesheets stay out of the test DOM.
  test: { css: { include: [/\/apps\/web\/src\/.+\.css/] } },
});
