import { odDevShell } from "@opendesignai/dev-runtime/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const entry = "src/App.tsx";

export default defineConfig({
  root: import.meta.dirname,
  publicDir: false,
  optimizeDeps: { entries: [entry] },
  plugins: [
    react(),
    odDevShell({
      manifestPath: "open-design.json",
      entry: `/${entry}`,
      home: "/game",
      strictNegotiation: true,
    }),
  ],
  server: { host: "127.0.0.1", port: 5173, strictPort: true },
});
