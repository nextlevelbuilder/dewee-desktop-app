import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const root = fileURLToPath(new URL(".", import.meta.url));
/** The checkout whose client code is measured: this one, or an earlier version's to compare with. */
const checkout = resolve(process.env.CHECKOUT ?? join(root, "../../../.."));
const source = (name: string) => join(checkout, "packages", name, "src");

export default defineConfig({
  root,
  plugins: [react()],
  resolve: {
    alias: [
      { find: "@conversation", replacement: join(source("app-core"), "features/conversation") },
      ...["app-core", "core", "ui"].map((name) => ({ find: new RegExp(`^@dewee/${name}$`), replacement: join(source(name), "index.ts") })),
    ],
    dedupe: ["react", "react-dom"],
  },
  build: { target: "es2022", outDir: process.env.OUT_DIR ?? "dist", emptyOutDir: true },
  preview: { port: 5329, strictPort: true },
});
