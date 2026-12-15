import { auditPackage } from "./build/audit.ts";
import { Features } from "lightningcss";
import tailwindcss from "@tailwindcss/vite";
import { hostedGame } from "./build/hosted.ts";
import { gameLocalePlugin } from "./src/locales/plugin.ts";
import { productCss } from "./build/product-css.ts";
import { gameDefines } from "./build/workspace-inputs.ts";
import { readFileSync } from "node:fs";
import { posix, resolve } from "node:path";
import { esmExternalRequirePlugin } from "rolldown/plugins";
import { defineConfig, normalizePath, type Plugin } from "vite";
import { gameResolve, resolveHost } from "./build/resolve-host.ts";
import { gamePackageGraph, isPeer, peers } from "./build/package-graph.ts";

function storeReact(id: string, importer?: string) {
  return id === "react" && importer !== undefined && normalizePath(importer).includes("/use-sync-external-store/cjs/");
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

export default defineConfig(({ mode }) => {
  const hosted = mode === "hosted";
  const assets = new Set<string>();
  return {
    root: import.meta.dirname,
    base: "./",
    publicDir: false,
    css: {
      postcss: { plugins: [productCss()] },
      modules: { generateScopedName: "game-[local]-[hash:base64:6]" },
      // The shell owns color-scheme. Keep light-dark() native as it does.
      lightningcss: { exclude: Features.LightDark },
    },
    define: { ...gameDefines, "process.env.NODE_ENV": JSON.stringify("production") },
    resolve: gameResolve,
    plugins: [
      auditPackage(hosted, assets),
      {
        name: "game:disable-remote-lottie",
        enforce: "pre",
        transform(code, id) {
          if (!normalizePath(id).endsWith("/@google/model-viewer/dist/model-viewer.js")) return;
          const loader = "import(/* webpackIgnore: true */ this.lottieLoaderUrl)";
          if (!code.includes(loader)) this.error("Review the model-viewer Lottie loader");
          // Game never requests Lottie textures. The upstream fallback executes a configurable CDN module.
          return code.replace(loader, 'Promise.reject(new Error("Lottie textures are unavailable in Game"))');
        },
      },
      tailwindcss(), gameLocalePlugin(),
      resolveHost(), gamePackageGraph(assets), hosted ? hostedGame() : gameCssImports(),
      {
        name: "game:artwork-notices",
        generateBundle(_options, bundle) {
          if (!Object.keys(bundle).some((name) => name.endsWith(".svg"))) return;
          for (const name of [
            "platforms/NOTICE.md", "platforms/CC0-LICENSE.txt", "platforms/remix-icon-LICENSE.txt", "platforms/sources.json",
            "providers/NOTICE.md", "providers/lobe-icons-LICENSE.txt", "providers/cherry-ui-LICENSE.txt", "providers/sources.json",
            "remix-icon-LICENSE.txt", "remix-icon-NOTICE.txt",
          ]) {
            const source = readFileSync(resolve(import.meta.dirname, "../design-system", name));
            this.emitFile({ type: "asset", fileName: "notices/" + (hosted ? name.replace(/\.md$/, ".txt") : name), source });
          }
        },
      },
      {
        name: "game:store-react-peer",
        enforce: "pre",
        resolveId(id, importer) {
          if (storeReact(id, importer)) return resolve(import.meta.dirname, "build/react-peer.js");
        },
      },
      esmExternalRequirePlugin({ external: peers }),
    ],
    worker: { plugins: () => [resolveHost(), gamePackageGraph()] },
    build: {
      lib: { entry: resolve(import.meta.dirname, "src/App.tsx"), formats: ["es"], fileName: "App" },
      outDir: hosted ? "out/hosted/dist" : "dist",
      cssCodeSplit: !hosted,
      rolldownOptions: { external: (id, importer) => isPeer(id) && !storeReact(id, importer) },
    },
  };
});
