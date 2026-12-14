import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { pathToFileURL } from "node:url";
import { productBasePath, validateManifest } from "@opendesignai/contracts";
import { checkProduct, createFakeHost, formatReport } from "@opendesignai/contracts/testing";
import { Window } from "happy-dom";
import { act } from "react";
import { build } from "vite";
import manifest from "@opendesignai/game/open-design.json" with { type: "json" };
import pkg from "./package.json" with { type: "json" };
import { checkDist } from "./check-dist.mjs";

const entry = pkg.name + manifest.od.app.mount.expose.slice(1);
const cssImports = stubCssImports(new URL("./dist/", import.meta.url));
after(() => cssImports.deregister());

function stubCssImports(directory) {
  return registerHooks({
    load(url, context, nextLoad) {
      if (!url.startsWith(directory.href) || !url.endsWith(".css")) return nextLoad(url, context);
      return { format: "module", source: "", shortCircuit: true };
    },
  });
}

function temporaryDirectory(t) {
  const directory = mkdtempSync(join(tmpdir(), "opengame-package-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function browser(t, path = "/game") {
  const window = new Window({ url: "http://localhost" + path });
  Object.assign(globalThis, { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true });
  t.after(async () => {
    await window.close();
    delete globalThis.window;
    delete globalThis.document;
    delete globalThis.IS_REACT_ACT_ENVIRONMENT;
  });
  return window;
}

function buildFixture(probe, options = {}) {
  return build({
    configFile: join(import.meta.dirname, "vite.config.ts"),
    logLevel: "silent",
    build: { lib: { entry: probe }, write: false, ...options },
  });
}

test("the manifest maps to a built ESM mount with declarations for the pinned development shell", async () => {
  assert.deepEqual(validateManifest(manifest), []);
  assert.equal(productBasePath(manifest.name), "/game");
  assert.equal(manifest.version, pkg.version);
  assert.match(readFileSync(new URL(pkg.exports["./App"].types, import.meta.url), "utf8"), /function mount\(/);
  const module = await import(entry);
  assert.deepEqual(Object.keys(module), ["mount"]);
  assert.equal(typeof module.mount, "function");
});

test("the mount displays the shell account, reacts to changes, and cleans up on unmount", async (t) => {
  browser(t);

  const report = await checkProduct({
    manifest,
    async load() {
      const { mount } = await import(entry);
      return {
        async mount(element, context) {
          let handle;
          await act(async () => {
            handle = await mount(element, context);
          });
          return { unmount: () => act(async () => handle.unmount()) };
        },
      };
    },
    host: { state: { account: { state: "signed-in", user: { id: "test-user" } } } },
    async exercise({ element, host }) {
      assert.equal(element.querySelector("h1")?.textContent, "OpenGame");
      const status = element.querySelector('[role="status"]');
      assert.equal(status?.textContent, "Signed in");
      await act(async () => {
        host.emit("session@1", "accountChanged", { state: "signed-out" });
      });
      assert.equal(status?.textContent, "Signed out");
    },
  });
  assert.ok(report.ok, formatReport(report));
});

test("a failed mount disposes the browser router", async (t) => {
  const window = browser(t);
  const added = t.mock.method(window, "addEventListener");
  const removed = t.mock.method(window, "removeEventListener");
  const context = createFakeHost({ product: manifest.name }).context();
  const { mount } = await import(entry);

  await assert.rejects(mount(window.document.createTextNode("invalid container"), context), /not a DOM element/);
  const registered = added.mock.calls.find(({ arguments: args }) => args[0] === "popstate");
  assert.ok(registered, "The router registered a popstate listener");
  assert.ok(removed.mock.calls.some(({ arguments: args }) =>
    args[0] === "popstate" && args[1] === registered.arguments[1]), "The router released its popstate listener");
});

for (const basePath of [productBasePath(manifest.name), "/studios/game"]) {
  test(`an unknown route returns to Game at ${basePath} and unmounts only once`, async (t) => {
    const window = browser(t, `${basePath}/unknown/child`);
    const removed = t.mock.method(window, "removeEventListener");
    const element = window.document.body.appendChild(window.document.createElement("div"));
    const context = createFakeHost({ product: manifest.name, basePath }).context();
    const { mount } = await import(entry);

    let handle;
    await act(async () => { handle = await mount(element, context); });
    try {
      assert.equal(element.querySelector("h1")?.textContent, "Game page not found");
      const link = element.querySelector(`a[href="${basePath}"]`);
      assert.ok(link);
      await act(async () => link.click());
      assert.equal(window.location.pathname, basePath);
      assert.equal(element.querySelector("h1")?.textContent, "OpenGame");
    } finally {
      await act(async () => handle.unmount());
      const removals = removed.mock.callCount();
      await act(async () => handle.unmount());
      assert.equal(removed.mock.callCount(), removals);
    }
  });
}

test("the artifact scan rejects shared runtimes and browser side effects in lazy chunks", async (t) => {
  const directory = temporaryDirectory(t);
  writeFileSync(join(directory, "App.js"), "export {};");
  const lazy = join(directory, "lazy.js");
  const cases = [
    ["indexedDB.open('cache');", /raw browser/],
    ["navigator.serviceWorker.register('worker.js');", /raw browser/],
    ["new BroadcastChannel('account');", /raw browser/],
    ['document["cookie"] = "seen=1";', /raw browser/],
    ["localStorage.removeItem('draft');", /raw browser/],
    ['Symbol.for("react.transitional.element");', /embeds a React/],
    ['require("react-dom/client");', /through CommonJS/],
  ];
  for (const [source, reason] of cases) {
    writeFileSync(lazy, source);
    await assert.rejects(checkDist(directory), reason);
  }
});

test("the artifact scan distinguishes publishing text from executable Web Storage access", async (t) => {
  const directory = temporaryDirectory(t);
  const peers = ["react", "react/jsx-runtime", "react-dom/client", "react-router", "@opendesignai/shell-sdk"];
  writeFileSync(join(directory, "App.js"), peers.map(id => `import "${id}";`).join("\n") + '\nimport("./publish.mjs");');
  const chunk = join(directory, "publish.mjs");
  const text = [
    '// localStorage and sessionStorage only appear in publishing instructions.',
    'const guide = "Do not use localStorage or sessionStorage.";',
    'const files = new Map(); files.set("guide.md", "Never rely on localStorage");',
    'files.set("sdk.js", guide); files.get("id", "Avoid sessionStorage");',
    'setTimeout(() => {}, 0, "Do not use localStorage");',
    'const pattern = /localStorage/; files[pattern];',
    'function path(obj, cond) { let s = "a"; if (cond) s = s + "/" + s; return obj[s]; }',
    'function lookup(obj, key) { const text = "localStorage"; return obj[key]; }',
    'const body = "return 1"; new Function(body); setTimeout(() => {}, 0);',
    'const schedule = setTimeout; schedule(() => {}, 0, "Avoid localStorage");',
    'const prefix = flag ? "file" : "guide"; files[`${prefix}${flag ? "X" : "Y"}`];',
    'const sdk = `window.localStorage.getItem("${key}"); sessionStorage.setItem("old", "1");`;',
    'export { guide, sdk };',
  ].join("\n");
  writeFileSync(chunk, text);
  assert.equal(await checkDist(directory), 2);
  for (const expression of [
    "window.localStorage", "sessionStorage.clear()", "globalThis?.sessionStorage",
    'window?.["localStorage"]', "window[`sessionStorage`]", 'window["local" + "Storage"]',
    'const { localStorage: cache } = window', 'const { "sessionStorage": cache } = self',
    'window[useLocal ? "localStorage" : "sessionStorage"]', 'window[`local${"Storage"}`]',
    'Reflect.get(window, "sessionStorage")', 'const name = "localStorage"; window[name]',
    'const sdkPart = `value: ${localStorage.getItem("key")}`',
    'const task = () => window["session\\u0053torage"]',
    'eval("localStorage.clear()")', 'new Function("return sessionStorage")',
    '(0, eval)("localStorage.clear()")', '(0, window.eval)("localStorage.clear()")',
    '(window?.["eval"])("sessionStorage.clear()")',
    'const code = "localStorage.clear()"; eval(code)',
    'const code = "localStorage.clear()"; new Function(code)',
    'const code = "sessionStorage.clear()"; setTimeout(code, 0)',
    'eval("local" + "Storage.clear()")', 'eval("local\\u0053torage.clear()")',
    'new Function("return local" + "Storage")', 'eval(getCode())',
    'setInterval(getCode(), 1000)', 'Function(unknownBody)',
    'function lookup(k = "localStorage") { return window[k] }',
    'const a = "localStorage"; const b = a; window[b]',
    'const key = "localStorage"; window[`${key}`]',
    'const key = flag ? "localStorage" : "safe"; window[`${key}`]',
    'const left = flag ? "session" : "safe"; window[`${left}${one ? "Key" : "Storage"}`]',
    'const run = eval; run("localStorage.clear()")',
    'const wait = setTimeout; wait("localStorage.clear()", 0)',
    'const name = "eval"; window[name]("localStorage.clear()")',
    'const name = "ev"; const run = window[`${name}al`]; run(source)',
    'const wait = flag ? setInterval : run; wait("sessionStorage.clear()", 1)',
    'const make = Function; new make("return localStorage")',
    'const run = window.eval; run.call(null, "sessionStorage.clear()")',
    'const code = "localStorage.clear()"; eval.call(null, code)',
    'eval(window.payload)', 'eval(globalThis.code)', 'new Function(window.payload)()',
    'setTimeout(window.payload, 0)', 'setInterval(self.code, 5)',
    'import { mod } from "./mod.js"; eval(mod.code)',
    'eval(globalThis.x + "localStorage.clear()")',
    'window[globalThis.x + "localStorage"]', 'Reflect.get(window, globalThis.x + "sessionStorage")',
    'let code = "local"; code += "Storage.clear()"; eval(code)',
    'var k = "safe"; var k = "localStorage"; window[k]',
    'var code = "safe"; var code = "localStorage.clear()"; eval(code)',
    'for (let k = "safe"; false; ) {} const k = "sessionStorage"; window[k]',
    'for (let code = "safe"; false; ) {} const code = "localStorage.clear()"; eval(code)',
    'try {} catch (k) {} const k = "localStorage"; window[k]',
    'if (yes) { var k = "sessionStorage"; } window[k]',
    'const [k] = ["sessionStorage"]; window[k]',
    'const cfg = { k: "localStorage" }; window[cfg.k]',
    'new Function("v=localStorage", "return v")',
    'const prefix = "session"; window[prefix + "Storage"]',
    'Object.hasOwn(window, "localStorage")', 'Reflect.get.call(null, window, "sessionStorage")',
    '(() => {}).constructor("return localStorage")',
  ]) {
    writeFileSync(chunk, text + "\n" + expression);
    await assert.rejects(checkDist(directory), /raw browser/, expression);
  }
  writeFileSync(chunk, "export const broken =");
  await assert.rejects(checkDist(directory), { code: "PARSE_ERROR" });
  writeFileSync(chunk, text);
  writeFileSync(join(directory, "preview.html"), "<script>sessionStorage.clear()</script>");
  await assert.rejects(checkDist(directory), /raw browser/);
});

test("minified publishing data does not taint unrelated computed property names", async (t) => {
  const directory = temporaryDirectory(t);
  const entry = join(temporaryDirectory(t), "catalog.js");
  writeFileSync(entry, [
    'export const platform = "SUD OpenPaaS";',
    'export const guide = "Do not access localStorage or sessionStorage.";',
    'export function lookup(obj, key) { return obj[key]; }',
  ].join("\n"));
  const [result] = await build({
    configFile: false, logLevel: "silent",
    build: { lib: { entry, formats: ["es"] }, write: false },
  });
  const code = result.output.find(item => item.isEntry).code;
  assert.match(code, /localStorage/);
  const peers = ["react", "react/jsx-runtime", "react-dom/client", "react-router", "@opendesignai/shell-sdk"];
  writeFileSync(join(directory, "App.js"), peers.map(id => `import "${id}";`).join("\n") + "\n" + code);
  assert.equal(await checkDist(directory), 1);
});

test("the artifact scan rejects the real Rolldown require shim but accepts publishing instructions", async (t) => {
  const directory = temporaryDirectory(t);
  const entry = join(temporaryDirectory(t), "fixture.js");
  const peers = ["react", "react/jsx-runtime", "react-dom/client", "react-router", "@opendesignai/shell-sdk"];
  const imports = peers.map(id => `import "${id}";`).join("\n");
  const guide = readFileSync(join(import.meta.dirname, "../../skills/openmotion-game/references/openpaas-runtime3-port.md"), "utf8");
  assert.ok(guide.includes("Calling `require("));
  writeFileSync(join(directory, "App.js"), imports + "\nexport const guide = " + JSON.stringify(guide));
  assert.equal(await checkDist(directory), 1);

  writeFileSync(entry, "export const load = name => require(name)");
  const [result] = await build({
    configFile: false, logLevel: "silent",
    build: { lib: { entry, formats: ["es"] }, write: false },
  });
  const generated = result.output.find(item => item.isEntry);
  assert.ok(Object.hasOwn(generated.modules, "\0rolldown/runtime.js"));
  writeFileSync(join(directory, "runtime.js"), generated.code);
  await assert.rejects(checkDist(directory), /through CommonJS/);
});

test("the Game build rejects editor and legacy shell imports", async (t) => {
  const directory = temporaryDirectory(t);
  const probe = join(directory, "probe.js");
  for (const file of [
    "studio/src/player/cache.ts",
    "studio/src/utils/externalConflictStorage.ts",
    "studio/src/motion/googleOneTap.tsx",
    "studio/src/motion/popupAuth.ts",
    "studio/src/motion/launchModalConfig.ts",
    "studio/src/motion/campaignAttribution.ts",
    "packages/edit-core/index.ts",
  ]) {
    const input = join(directory, file);
    mkdirSync(dirname(input), { recursive: true });
    writeFileSync(input, "export const value = 1;");
    writeFileSync(probe, "export { value } from './" + file + "';");
    await assert.rejects(
      buildFixture(probe),
      new RegExp("Legacy Studio, editor, auth, or campaign input: .*" + RegExp.escape(file)),
    );
  }
});

test("the Game build imports the styles emitted for its entry and lazy chunks", async (t) => {
  const directory = temporaryDirectory(t);
  const probe = join(directory, "probe.js");
  const outDir = join(directory, "dist");
  writeFileSync(probe, 'import "./home.css"; export const load = () => import("./lazy.js");');
  writeFileSync(join(directory, "lazy.js"), 'import "./lazy.css"; export const lazy = 1;');
  writeFileSync(join(directory, "home.css"), '[data-od-product="game"] .home { display: block; }');
  writeFileSync(join(directory, "lazy.css"), '[data-od-product="game"] .lazy { display: none; }');

  await buildFixture(probe, { outDir, write: true });
  const output = readdirSync(outDir);
  const source = (file) => readFileSync(join(outDir, file), "utf8");
  const stylesheetImport = /^import "\.\/([^"\n]+\.css)";/;
  const entryStylesheet = source("App.js").match(stylesheetImport)?.[1];
  assert.ok(entryStylesheet, "Expected a stylesheet import in App.js");
  assert.match(source(entryStylesheet), /\.home\b/);
  assert.match(source("App.js"), /import\("\.\/lazy[^"\n]+\.js"\)/);
  const lazy = output.find((file) => /^lazy.*\.js$/.test(file));
  assert.ok(lazy, "Expected a lazy JS chunk");
  const lazyStylesheet = source(lazy).match(stylesheetImport)?.[1];
  assert.ok(lazyStylesheet, "Expected a stylesheet import in the lazy JS chunk");
  assert.match(source(lazyStylesheet), /\.lazy\b/);
  assert.equal(output.filter((file) => file.endsWith(".css")).length, 2);
  const outputEntry = pathToFileURL(join(realpathSync(outDir), "App.js"));
  const cssImports = stubCssImports(new URL("./", outputEntry));
  t.after(() => cssImports.deregister());
  const { load } = await import(outputEntry.href);
  assert.equal((await load()).lazy, 1);
});

test("the artifact scan checks stylesheet references and the product CSS scope", async (t) => {
  const directory = temporaryDirectory(t);
  const app = join(directory, "App.js");
  const stylesheet = join(directory, "App.css");
  const peers = ["react", "react/jsx-runtime", "react-dom/client", "react-router", "@opendesignai/shell-sdk"]
    .map((peer) => `import "${peer}";`).join("\n");
  const scoped = '[data-od-product="game"] .home { display: block; }';
  writeFileSync(stylesheet, scoped);
  writeFileSync(app, peers);
  await assert.rejects(async () => checkDist(directory), /Unreferenced stylesheet.*App\.css/);

  writeFileSync(app, 'import "./App.css";\n' + peers);
  for (const css of ["body { display: block; }", "@keyframes spin { to { opacity: 1; } }",
    '@property --progress { syntax: "<number>"; inherits: false; initial-value: 0; }']) {
    writeFileSync(stylesheet, css);
    await assert.rejects(async () => checkDist(directory), /globals\.styles.*App\.css/s);
  }
  writeFileSync(stylesheet, scoped);
  assert.equal(await checkDist(directory), 2);
  rmSync(stylesheet);
  await assert.rejects(async () => checkDist(directory), /Missing stylesheet.*App\.css/);
});

test("the Game graph rejects CSS imports that bypass the module loader", async (t) => {
  const directory = temporaryDirectory(t);
  const probe = join(directory, "probe.js");
  const css = "studio/src/legacy-shell/forbidden.css";
  mkdirSync(join(directory, dirname(css)), { recursive: true });
  writeFileSync(join(directory, css), '.shell { display: block; }');
  writeFileSync(probe, 'import "./probe.css";');
  writeFileSync(join(directory, "probe.css"), `@import "./${css}";`);
  await assert.rejects(buildFixture(probe), /Legacy Studio, editor, auth, or campaign input.*legacy-shell\/forbidden\.css/s);
});

test("the Game graph allows Studio Game sources and rejects other Motion modules", async (t) => {
  const directory = temporaryDirectory(t);
  const probe = join(directory, "probe.js");
  const motion = join(directory, "studio/src/motion");
  mkdirSync(join(motion, "game"), { recursive: true });
  writeFileSync(join(motion, "game", "model.ts"), "export const value = 1;");
  writeFileSync(join(motion, "reporting.ts"), "export const value = 2;");
  writeFileSync(probe, 'export { value } from "./studio/src/motion/game/model.ts";');
  await buildFixture(probe);
  writeFileSync(probe, 'export { value } from "./studio/src/motion/reporting.ts";');
  await assert.rejects(buildFixture(probe), /Legacy Studio, editor, auth, or campaign input.*motion\/reporting\.ts/s);
});

test("the Game graph rejects legacy assets inlined from import.meta.url", async (t) => {
  const directory = temporaryDirectory(t);
  const probe = join(directory, "probe.js");
  const asset = "studio/src/legacy-shell/forbidden.svg";
  mkdirSync(join(directory, dirname(asset)), { recursive: true });
  writeFileSync(join(directory, asset), '<svg xmlns="http://www.w3.org/2000/svg"/>');
  writeFileSync(probe, `export const url = new URL("./${asset}", import.meta.url);`);
  await assert.rejects(buildFixture(probe), /Legacy Studio, editor, auth, or campaign input.*legacy-shell\/forbidden\.svg/s);
});

test("npm packs only the product manifest and built files", () => {
  const [archive] = JSON.parse(execFileSync("npm", ["pack", "--dry-run", "--json"], {
    cwd: import.meta.dirname,
    encoding: "utf8",
  }));
  const paths = archive.files.map((file) => file.path);
  assert.deepEqual(paths.filter((file) => !file.startsWith("dist/")).sort(), [
    "open-design.json",
    "package.json",
  ]);
  assert.ok(paths.includes("dist/App.js"));
  assert.ok(paths.includes("dist/App.d.ts"));
});
