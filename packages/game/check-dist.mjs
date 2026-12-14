import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { checkProduct } from "@opendesignai/contracts/testing";
import { Window } from "happy-dom";
import { parseAst } from "vite";
import manifest from "./open-design.json" with { type: "json" };
import pkg from "./package.json" with { type: "json" };

const webStorage = /\b(?:localStorage|sessionStorage)\b/;
const otherBrowserApis = /\b(?:indexedDB|serviceWorker|BroadcastChannel)\b|\bdocument\s*(?:(?:\?\.|\.)\s*cookie\b|(?:\?\.)?\[\s*["']cookie["']\s*\])/;
const bundledReact = /react\.transitional\.element|Minified React error #|__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE|useNavigate\(\) may be used only in the context of a <Router>/;
// Rolldown 1.3.4 emits this diagnostic in its virtual runtime for dynamic require.
const requireDiagnostic = "in an environment that doesn't expose the `require` function.";
const requiresPeer = /\b(?:__)?require\s*\(\s*["'](?:react(?:-dom|-router)?|@opendesignai\/(?:contracts|shell-sdk))(?=[/"'])/;

function storageKey(node) {
  if (node?.type === "Literal") return node.value;
  if (node?.type === "TemplateLiteral") {
    let text = node.quasis[0].value.cooked;
    for (const [index, expression] of node.expressions.entries()) {
      const value = storageKey(expression);
      if (typeof value !== "string") return;
      text += value + node.quasis[index + 1].value.cooked;
    }
    return text;
  }
  if (node?.type === "BinaryExpression" && node.operator === "+") {
    const left = storageKey(node.left);
    const right = storageKey(node.right);
    if (typeof left === "string" && typeof right === "string") return left + right;
  }
}

// Publishing guides and generated iframe source are data. Walk the executable
// expressions (including template substitutions) and check computed keys too.
function usesWebStorage(program, source) {
  const stack = [program];
  const keys = new Set();
  const lookups = new Set();
  while (stack.length) {
    const node = stack.pop();
    if (node.type === "Identifier" && webStorage.test(node.name)) return true;
    if (node.type === "VariableDeclarator" || node.type === "AssignmentExpression") {
      const name = node.id ?? node.left;
      if (name.type === "Identifier" && webStorage.test(storageKey(node.init ?? node.right))) keys.add(name.name);
    }
    let key;
    if (node.type === "MemberExpression" && node.computed) key = node.property;
    if (node.type === "Property") key = node.key;
    if (node.type === "BinaryExpression" && node.operator === "in") key = node.left;
    if (node.type === "CallExpression" || node.type === "NewExpression") {
      const callee = node.callee.property ?? node.callee;
      const method = callee.name ?? storageKey(callee);
      if (["get", "set", "has", "deleteProperty", "getOwnPropertyDescriptor", "defineProperty"].includes(method)) {
        key = node.arguments[1];
      }
      if (["eval", "Function", "setTimeout", "setInterval"].includes(method) &&
          node.arguments.some(arg => webStorage.test(source.slice(arg.start, arg.end)))) return true;
    }
    if (key) {
      if (webStorage.test(storageKey(key)) || webStorage.test(source.slice(key.start, key.end))) return true;
      if (key.type === "Identifier" && node.computed !== false) lookups.add(key.name);
    }
    for (const child of Object.values(node)) {
      if (Array.isArray(child)) {
        for (const item of child) if (item?.type) stack.push(item);
      } else if (child?.type) stack.push(child);
    }
  }
  return !lookups.isDisjointFrom(keys);
}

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
    const message = file + " uses a raw browser storage or messaging API";
    assert.doesNotMatch(source, otherBrowserApis, message);
    if (file.endsWith(".css")) stylesheets.set(file, source);
    if (!/\.[cm]?js$/.test(file)) {
      assert.doesNotMatch(source, webStorage, message);
      continue;
    }
    const program = parseAst(source);
    assert.ok(!usesWebStorage(program, source), message);
    assert.doesNotMatch(source, bundledReact, file + " embeds a React or React Router runtime");
    const commonJS = file + " loads a host peer through CommonJS";
    assert.doesNotMatch(source, requiresPeer, commonJS);
    assert.ok(!source.includes(requireDiagnostic), commonJS);
    for (const node of program.body) {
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
