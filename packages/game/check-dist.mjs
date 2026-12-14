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
const requireDiagnostic = "in an environment that doesn't expose the `require` function. See https://rolldown.rs/in-depth/bundling-cjs#require-external-modules";
const requiresPeer = /\b(?:__)?require\s*\(\s*["'](?:react(?:-dom|-router)?|@opendesignai\/(?:contracts|shell-sdk))(?=[/"'])/;

const storageName = /^(localStorage|sessionStorage)$/;
const functionTypes = new Set(["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"]);

function unwrap(node) {
  while (node?.type === "ChainExpression" || node?.type === "SequenceExpression") {
    node = node.expression ?? node.expressions.at(-1);
  }
  return node;
}

function nameOf(node) {
  const value = unwrap(node);
  if (value?.type === "MemberExpression") return nameOf(value.property);
  return value?.name ?? value?.value;
}

// Each minified function can reuse the same identifier for unrelated values.
// Record declarations before checking reads, including references in closures.
function usesWebStorage(program, source) {
  const scopes = new WeakMap();
  const calls = [], properties = [], writes = [];
  const stack = [[program, null, null]];
  while (stack.length) {
    const [node, outer, parent] = stack.pop();
    if (node.type === "Identifier" && storageName.test(node.name)) return true;
    const fn = functionTypes.has(node.type);
    const block = fn || node.type === "Program" || node.type === "BlockStatement";
    const scope = block ? Object.create(outer) : outer;
    if (node.type === "Identifier") scopes.set(node, scope);
    if (node.type === "FunctionDeclaration" && node.id) outer[node.id.name] = [node];
    if (fn) {
      const executor = parent.type === "NewExpression" && nameOf(parent.callee) === "Promise";
      for (const param of node.params) {
        if (param.type === "Identifier") scope[param.name] = [executor ? node : null];
      }
    }
    if (node.type === "ImportSpecifier" && parent.source.value === "react") scope[node.local.name] = [node];
    if (node.type === "VariableDeclarator") {
      if (node.id.type === "Identifier") scope[node.id.name] = [node.init];
      if (node.id.type === "ArrayPattern" && node.init?.type === "ArrayExpression") {
        for (const [index, item] of node.id.elements.entries()) {
          if (item?.type === "Identifier") scope[item.name] = [node.init.elements[index]];
        }
      }
    }
    if (node.type === "AssignmentPattern" && node.left.type === "Identifier") scope[node.left.name] = [node.right];
    if (node.type === "AssignmentExpression" && node.left.type === "Identifier") writes.push([scope, node]);
    if (node.type === "MemberExpression" && node.computed) properties.push(node.property);
    if (node.type === "Property" && (node.computed || parent.type === "ObjectPattern")) properties.push(node.key);
    if (node.type === "BinaryExpression" && node.operator === "in") properties.push(node.left);
    if (node.type === "CallExpression" || node.type === "NewExpression") calls.push(node);
    for (const child of Object.values(node)) {
      if (Array.isArray(child)) {
        for (const item of child) if (item?.type) stack.push([item, scope, node]);
      } else if (child?.type) stack.push([child, scope, node]);
    }
  }
  for (const [scope, node] of writes) (scope[node.left.name] ??= []).push(node.right);

  // Trace static names and code separately. Dynamic code must be inspectable,
  // while ordinary computed keys and function callbacks remain valid.
  function values(node, depth = 0) {
    if (!node || depth > 16) return [undefined];
    const read = expr => values(expr, depth + 1);
    if (node.type === "Identifier") {
      const bindings = scopes.get(node)?.[node.name];
      return bindings ? bindings.flatMap(read) : [undefined];
    }
    if (node.type === "Literal") return [typeof node.value === "string" ? node.value : undefined];
    if (node.type === "ConditionalExpression") return [...read(node.consequent), ...read(node.alternate)];
    if (node.type === "LogicalExpression") return [...read(node.left), ...read(node.right)];
    if (node.type === "BinaryExpression" && node.operator === "+") {
      const right = read(node.right);
      return read(node.left).flatMap(a => right.map(b =>
        typeof a === "string" && typeof b === "string" ? a + b : undefined));
    }
    if (node.type === "TemplateLiteral") {
      let text = node.quasis[0].value.cooked;
      for (const [index, expression] of node.expressions.entries()) {
        const parts = read(expression);
        if (parts.length !== 1 || typeof parts[0] !== "string") return [undefined];
        text += parts[0] + node.quasis[index + 1].value.cooked;
      }
      return [text];
    }
    if (node.type === "MemberExpression" && node.object.type === "Identifier") {
      const key = nameOf(node.property);
      const bindings = scopes.get(node.object)?.[node.object.name] ?? [];
      return bindings.flatMap(binding => {
        if (binding?.type !== "ObjectExpression") return [undefined];
        const field = binding.properties.find(entry => nameOf(entry.key) === key);
        return read(field?.value);
      });
    }
    if (node.type === "CallExpression" && node.callee.type === "Identifier" &&
        scopes.get(node.callee)?.[node.callee.name]?.[0]?.imported?.name === "useCallback") return read(node.arguments[0]);
    if (functionTypes.has(node.type)) return [node];
    return unwrap(node) !== node ? read(unwrap(node)) : [undefined];
  }

  for (const call of calls) {
    let callee = unwrap(call.callee);
    let args = call.arguments;
    if (nameOf(callee) === "call") {
      callee = unwrap(callee.object);
      args = args.slice(1);
    }
    const method = nameOf(callee);
    const receiver = unwrap(callee?.object);
    if (["Reflect", "Object"].includes(nameOf(receiver)) &&
        ["get", "set", "has", "hasOwn", "deleteProperty", "getOwnPropertyDescriptor", "defineProperty"].includes(method)) {
      properties.push(args[1]);
    }
    const timer = method === "setTimeout" || method === "setInterval";
    const constructor = method === "Function" || (method === "constructor" && functionTypes.has(receiver?.type));
    if (timer || constructor || method === "eval") {
      for (const code of constructor ? args : args.slice(0, 1)) {
        for (const value of values(code)) {
          if (timer && functionTypes.has(value?.type)) continue;
          if (typeof value !== "string" || webStorage.test(value)) return true;
        }
      }
    }
  }
  return properties.some(property => {
    if (!property) return false;
    const keys = values(property);
    return keys.some(key => storageName.test(key)) ||
      (keys.includes(undefined) && webStorage.test(source.slice(property.start, property.end)));
  });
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
