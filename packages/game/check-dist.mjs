import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseAst } from "vite";
import pkg from "./package.json" with { type: "json" };

const rawStorage = /\b(?:indexedDB|serviceWorker|BroadcastChannel|localStorage|sessionStorage)\b|\bdocument\s*(?:(?:\?\.|\.)\s*cookie\b|(?:\?\.)?\[\s*["']cookie["']\s*\])/;
const bundledReact = /react\.transitional\.element|Minified React error #|__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE|useNavigate\(\) may be used only in the context of a <Router>/;
const requiresPeer = /Calling .require.|\b(?:__)?require\s*\(\s*["'](?:react(?:-dom|-router)?|@opendesignai\/(?:contracts|shell-sdk))(?=[/"'])/;

export function checkDist(directory) {
  const entry = pkg.exports["./App"].import.replace("./dist/", "");
  const files = readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((file) => file.isFile() && /\.(?:[cm]?js|css|html)$/.test(file.name))
    .map((file) => join(file.parentPath, file.name));
  assert.ok(files.includes(join(directory, entry)), "Missing built mount entry");

  const imports = new Set();
  for (const file of files) {
    const source = readFileSync(file, "utf8");
    assert.doesNotMatch(source, rawStorage, file + " uses a raw browser storage or messaging API");
    if (!/\.[cm]?js$/.test(file)) continue;
    assert.doesNotMatch(source, bundledReact, file + " embeds a React or React Router runtime");
    assert.doesNotMatch(source, requiresPeer, file + " loads a host peer through CommonJS");
    for (const node of parseAst(source).body) {
      if (node.type === "ImportDeclaration") imports.add(node.source.value);
    }
  }
  for (const id of ["react", "react/jsx-runtime", "react-dom/client", "react-router", "@opendesignai/shell-sdk"]) {
    assert.ok(imports.has(id), "Missing external ESM import for " + id);
  }
  return files.length;
}

if (import.meta.main) {
  const count = checkDist(join(import.meta.dirname, "dist"));
  console.log("Checked " + count + " Game artifact file(s) for host peers and browser isolation.");
}
