import { posix, resolve } from "node:path";
import { esmExternalRequirePlugin } from "rolldown/plugins";
import { defineConfig, type Plugin } from "vite";
import { gameResolve, resolveHost } from "./build/resolve-host.ts";
import { gamePackageGraph, isPeer, peers } from "./build/package-graph.ts";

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
