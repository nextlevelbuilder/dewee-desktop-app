import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { VitePWA } from "vite-plugin-pwa";

export default defineConfig({
  build: { target: "es2022" },
  plugins: [
    react(),
    VitePWA({
      registerType: "prompt",
      includeAssets: ["favicon.svg"],
      manifest: {
        name: "Dewee Chat",
        short_name: "Dewee",
        description: "Your team and its agents, one room.",
        theme_color: "#5b4ee0",
        background_color: "#f7f6fc",
        display: "standalone",
        start_url: "/",
        icons: [{ src: "/favicon.svg", sizes: "any", type: "image/svg+xml", purpose: "any" }],
      },
      // Cache only the public app shell; never API responses or user content. Sign-in
      // navigations (/bff/auth/*) must reach the Worker BFF, never the cached shell.
      workbox: {
        globPatterns: ["**/*.{js,css,html,svg,png,woff2}"],
        navigateFallback: "/index.html",
        navigateFallbackDenylist: [/^\/(api|auth|bff)(\/|\?|$)/],
        runtimeCaching: [],
      },
    }),
  ],
  server: { port: 5173, strictPort: true },
});
