import { odDevShell } from "@opendesignai/dev-runtime/vite";
import react from "@vitejs/plugin-react";
import { resolve } from "node:path";
import { gameResolve, resolveHost } from "./build/resolve-host.ts";
import { defineConfig } from "vite";

const entry = "src/App.tsx";

export default defineConfig({
  root: import.meta.dirname,
  publicDir: false,
  resolve: gameResolve,
  worker: { plugins: () => [resolveHost()] },
  optimizeDeps: { entries: [entry] },
  plugins: [
    resolveHost(),
    react(),
    odDevShell({
      manifestPath: "open-design.json",
      entry: `/${entry}`,
      home: "/game",
      strictNegotiation: true,
    }),
  ],
  server: {
    fs: {
      allow: ["studio/src", "packages", "shared", "tracking", "node_modules", "templates/games"]
        .map((path) => resolve(import.meta.dirname, "../..", path)),
    },
    host: "127.0.0.1", port: 5173, strictPort: true,
  },
});
