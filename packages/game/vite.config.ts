import { resolve } from "node:path";
import { esmExternalRequirePlugin } from "rolldown/plugins";
import { defineConfig, normalizePath, type Plugin } from "vite";
import pkg from "./package.json" with { type: "json" };

const peers = Object.keys(pkg.peerDependencies).map((peer) => new RegExp("^" + peer + "(?:/|$)"));
const isPeer = (id: string) => peers.some((peer) => peer.test(id));
const legacyStudio = /(?:^|\/)studio\/src\/(?:(?:design|player|render|router|legacy-host|legacy-shell)\/|(?:App|main|playerEntry|startStudio)\.[jt]sx?$)/;
const legacyShellModule = /(?:^|\/)studio\/src\/.*\/(?:externalConflictStorage|googleOneTap|popupAuth|campaign[^/]*|[^/]*launchModal[^/]*)\.[\w.]+$/i;
const editorKernel = /(?:^|\/)(?:packages\/edit-core\/|(?:editor-runtime|editor-server|kernel-dispatcher)\.ts$|node_modules\/@hyperframes\/(?:core|studio-server)\/)/;

function gamePackageGraph(): Plugin {
  function forbiddenInput(id: string) {
    const file = normalizePath(id.split("?")[0].replace(/^\0/, ""));
    if (
      legacyStudio.test(file) ||
      legacyShellModule.test(file) ||
      editorKernel.test(file) ||
      file.endsWith("/shared/auth-popup.ts")
    ) {
      return "Legacy Studio, editor, auth, or campaign input";
    }
    const dependency = file.split("/node_modules/").at(-1) ?? "";
    if (file !== dependency && isPeer(dependency)) return "Bundled host peer";
  }

  return {
    name: "game:package-graph",
    load: {
      order: "pre",
      handler(id) {
        const reason = forbiddenInput(id);
        if (reason) this.error(reason + ": " + id);
        return null;
      },
    },
  };
}

export default defineConfig({
  root: import.meta.dirname,
  publicDir: false,
  plugins: [gamePackageGraph(), esmExternalRequirePlugin({ external: peers })],
  worker: { plugins: () => [gamePackageGraph()] },
  build: {
    lib: { entry: resolve(import.meta.dirname, "src/App.tsx"), formats: ["es"], fileName: "App" },
    rolldownOptions: { external: isPeer },
  },
});
