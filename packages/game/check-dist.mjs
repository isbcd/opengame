import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { checkProduct } from "@opendesignai/contracts/testing";
import { Window } from "happy-dom";
import { parseAst } from "vite";
import manifest from "./open-design.json" with { type: "json" };
import pkg from "./package.json" with { type: "json" };

const rawStorage = /\b(?:indexedDB|serviceWorker|BroadcastChannel|localStorage|sessionStorage)\b|\bdocument\s*(?:(?:\?\.|\.)\s*cookie\b|(?:\?\.)?\[\s*["']cookie["']\s*\])/;
const bundledReact = /react\.transitional\.element|Minified React error #|__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE|useNavigate\(\) may be used only in the context of a <Router>/;
const requiresPeer = /Calling .require.|\b(?:__)?require\s*\(\s*["'](?:react(?:-dom|-router)?|@opendesignai\/(?:contracts|shell-sdk))(?=[/"'])/;

async function checkCssScope(stylesheets) {
  if (!stylesheets.size) return;

  const window = new Window({ url: "http://localhost/game" });
  const { document } = window;
  try {
    const styles = [...stylesheets.values()].map((source) => {
      const style = document.createElement("style");
      style.textContent = source;
      Object.defineProperty(style, "sheet", { value: null });
      return style;
    });
    const report = await checkProduct({
      manifest,
      document,
      mount(element) {
        document.head.append(...styles);
        const content = element.appendChild(document.createElement("main"));
        return {
          unmount() {
            for (const style of styles) style.remove();
            content.remove();
          },
        };
      },
    });
    const checks = report.checks.filter(({ id }) => id === "globals.styles");
    assert.ok(checks.length, "The contract did not run globals.styles");
    for (const check of checks) {
      assert.equal(check.status, "pass", `globals.styles in ${[...stylesheets.keys()].join(", ")}\n${check.details.join("\n")}`);
    }
  } finally {
    await window.close();
  }
}

export async function checkDist(directory) {
  directory = resolve(directory);
  const entry = pkg.exports["./App"].import.replace("./dist/", "");
  const files = readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((file) => file.isFile() && /\.(?:[cm]?js|css|html)$/.test(file.name))
    .map((file) => join(file.parentPath, file.name));
  assert.ok(files.includes(join(directory, entry)), "Missing built mount entry");

  const imports = new Set();
  const cssImports = new Set();
  const stylesheets = new Map();
  for (const file of files) {
    const source = readFileSync(file, "utf8");
    assert.doesNotMatch(source, rawStorage, file + " uses a raw browser storage or messaging API");
    if (file.endsWith(".css")) stylesheets.set(file, source);
    if (!/\.[cm]?js$/.test(file)) continue;
    assert.doesNotMatch(source, bundledReact, file + " embeds a React or React Router runtime");
    assert.doesNotMatch(source, requiresPeer, file + " loads a host peer through CommonJS");
    for (const node of parseAst(source).body) {
      if (node.type !== "ImportDeclaration") continue;
      const id = node.source.value;
      imports.add(id);
      if (!id.endsWith(".css")) continue;
      assert.match(id, /^\.\.?\//, `Stylesheet import must be relative in ${file}: ${id}`);
      cssImports.add(resolve(dirname(file), id));
    }
  }
  for (const id of ["react", "react/jsx-runtime", "react-dom/client", "react-router", "@opendesignai/shell-sdk"]) {
    assert.ok(imports.has(id), "Missing external ESM import for " + id);
  }
  for (const css of cssImports) assert.ok(stylesheets.has(css), "Missing stylesheet " + css);
  for (const css of stylesheets.keys()) assert.ok(cssImports.has(css), "Unreferenced stylesheet " + css);
  await checkCssScope(stylesheets);
  return files.length;
}

if (import.meta.main) {
  const count = await checkDist(join(import.meta.dirname, "dist"));
  console.log("Checked " + count + " Game artifact file(s) for host peers, browser isolation, and stylesheet references and scope.");
}
