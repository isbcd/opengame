import { posix, resolve } from "node:path";
import { esmExternalRequirePlugin } from "rolldown/plugins";
import { defineConfig, normalizePath, type Plugin } from "vite";
import { gameResolve, resolveHost } from "./build/resolve-host.ts";
import { isLegacyInput } from "./build/legacy-inputs.ts";
import pkg from "./package.json" with { type: "json" };

// Keep literal package names in the regular expressions used for subpath exports.
const peers = Object.keys(pkg.peerDependencies).map((peer) => {
  const literal = peer.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp("^" + literal + "(?:/|$)");
});
const isPeer = (id: string) => peers.some((peer) => peer.test(id));

function gamePackageGraph(): Plugin {
  function forbiddenInput(id: string) {
    const file = normalizePath(id.split("?")[0].replace(/^\0/, ""));
    if (isLegacyInput(file)) return "Legacy Studio, editor, auth, or campaign input";
    const dependency = file.split("/node_modules/").at(-1) ?? "";
    if (file !== dependency && isPeer(dependency)) return "Bundled host peer";
  }

  return {
    name: "game:package-graph",
    configResolved(config) {
      for (const name of ["vite:css", "vite:asset-import-meta-url"]) {
        const hook = config.plugins.find((plugin) => plugin.name === name)?.transform;
        if (!hook || typeof hook === "function") throw new Error(`Cannot inspect dependencies of ${name}`);
        const transform = hook.handler;
        hook.handler = async function (...args) {
          const dependencies = new Set<string>();
          const context: typeof this = Object.create(this);
          context.addWatchFile = (file) => {
            dependencies.add(file);
            this.addWatchFile(file);
          };
          const result = await transform.apply(context, args);
          for (const file of dependencies) {
            const reason = forbiddenInput(file);
            if (reason) this.error(`${reason}: ${file} from ${args[1]}`);
          }
          return result;
        };
      }
    },
    load: {
      order: "pre",
      handler(id) {
        const reason = forbiddenInput(id);
        if (reason) this.error(reason + ": " + id);
        return null;
      },
    },
    generateBundle: {
      order: "post",
      handler(_options, bundle) {
        for (const output of Object.values(bundle)) {
          if (output.type !== "asset") continue;
          for (const source of output.originalFileNames) {
            const file = resolve(this.environment.config.root, source);
            const reason = forbiddenInput(file);
            if (reason) this.error(`${reason}: ${file} in ${output.fileName}`);
          }
        }
      },
    },
  };
}

function gameCssImports(): Plugin {
  return {
    name: "game:css-imports",
    generateBundle: {
      order: "post",
      handler(_options, bundle) {
        function collectCss(file: string, visited: Set<string>, styles: Set<string>) {
          const chunk = bundle[file];
          if (chunk?.type !== "chunk" || visited.has(file)) return;
          visited.add(file);
          for (const dependency of chunk.imports) collectCss(dependency, visited, styles);
          for (const css of chunk.viteMetadata?.importedCss ?? []) styles.add(css);
        }

        for (const chunk of Object.values(bundle)) {
          if (chunk.type !== "chunk") continue;
          const styles = new Set(chunk.isEntry ? undefined : chunk.viteMetadata?.importedCss);
          if (chunk.isEntry) collectCss(chunk.fileName, new Set(), styles);
          const imports = [...styles].map((css) => {
            const relative = posix.relative(posix.dirname(chunk.fileName), css);
            const href = relative.startsWith("../") ? relative : "./" + relative;
            return `import ${JSON.stringify(href)};\n`;
          });
          chunk.code = imports.join("") + chunk.code;
        }
      },
    },
  };
}

export default defineConfig({
  root: import.meta.dirname,
  publicDir: false,
  resolve: gameResolve,
  plugins: [resolveHost(), gamePackageGraph(), gameCssImports(), esmExternalRequirePlugin({ external: peers })],
  worker: { plugins: () => [resolveHost(), gamePackageGraph()] },
  build: {
    lib: { entry: resolve(import.meta.dirname, "src/App.tsx"), formats: ["es"], fileName: "App" },
    cssCodeSplit: true,
    rolldownOptions: { external: isPeer },
  },
});
