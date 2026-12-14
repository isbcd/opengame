import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { checkHosted } from "./check-hosted.mjs";
import { sharedRange } from "./build/hosted.ts";
import manifest from "./open-design.json" with { type: "json" };

const dist = join(import.meta.dirname, "dist");
test("the browser entry resolves without a CSS loader and keeps the npm declaration separate", async () => {
  const hosted = await import("./dist/App.js");
  assert.equal(typeof hosted.mount, "function");
  assert.deepEqual(Object.keys(hosted), ["mount"]);
  assert.match(readFileSync(join(import.meta.dirname, "npm/dist/App.d.ts"), "utf8"), /function mount\(/);
  for (const family of ["platforms", "providers"]) {
    const original = join(import.meta.dirname, "../design-system", family, "NOTICE.md");
    assert.deepEqual(readFileSync(join(dist, "notices", family, "NOTICE.txt")), readFileSync(original));
  }
});

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "game-browser-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, ".vite"));
  const write = (file, source) => writeFileSync(join(dir, file), source);
  const imports = ["react", "react/jsx-runtime", "react-dom/client", "react-router", "@opendesignai/shell-sdk"];
  const shared = Object.fromEntries(imports.map(id => [id, sharedRange(id)]));
  const chunks = {
    "App.js": { file: "App.js", isEntry: true, imports: [], dynamicImports: ["lazy.js"], css: ["App.css"] },
    "lazy.js": { file: "lazy.js", imports: [], dynamicImports: [] },
  };
  const metadata = () => {
    write(".vite/manifest.json", JSON.stringify(chunks));
    write(".vite/game.json", JSON.stringify({ manifest, shared }));
  };
  metadata();
  write("App.js", imports.map(id => `import "${id}";`).join("\n") + '\nexport function mount() { return import("./lazy.js"); }');
  write("App.css", '[data-od-product="game"] .demo { display: flex }');
  write("lazy.js", "export const image = new URL('poster.svg', import.meta.url);");
  write("poster.svg", '<svg xmlns="http://www.w3.org/2000/svg"/>');
  return { dir, write, chunks, shared, metadata };
}

test("hosted metadata must describe the entire static and lazy graph and its peer ranges", async t => {
  const { dir, chunks, shared, metadata } = fixture(t);
  await checkHosted(dir);
  chunks["lazy.js"].isEntry = true;
  metadata();
  await assert.rejects(checkHosted(dir), /one Game entry/);
  delete chunks["lazy.js"].isEntry;
  chunks["App.js"].imports.push("missing.js");
  metadata();
  await assert.rejects(checkHosted(dir), /App.js imports/);
  chunks["App.js"].imports = [];
  shared.react = "1";
  metadata();
  await assert.rejects(checkHosted(dir), /shared imports/);
  shared.react = sharedRange("react");
  delete shared["react-dom/client"];
  metadata();
  await assert.rejects(checkHosted(dir), /shared imports/);
});

test("unsupported public files cannot be shipped through the gateway", async t => {
  const { dir, write } = fixture(t);
  for (const file of ["App.d.ts", "App.js.map", "index.html", "source.mjs.map", "README.md", ".vite/unexpected.js"]) {
    write(file, "invalid");
    await assert.rejects(checkHosted(dir), /hosted (asset|path)/);
    rmSync(join(dir, file));
  }
});

test("hosted chunks and styles cannot reference missing assets, other roots or unknown peers", async t => {
  const { dir, write } = fixture(t);
  for (const [code, reason] of [
    ['import "./App.css";', /browser JS import/],
    ['import "react/private";', /Unsupported Game host import/],
    ['import("unknown");', /Unsupported Game host import/],
    ['import(candidate);', /Unexpected computed module/],
    ['import("./missing.js");', /Missing hosted resource/],
    ['new URL("../outside.svg", import.meta.url);', /Missing hosted resource/],
    ['new URL("/image.svg", import.meta.url);', /Non-relative/],
    ['new URL(candidate, import.meta.url);', /Unknown hosted asset/],
    ['new URL(`/image.svg`, import.meta.url);', /Non-relative/],
    ['const src = "/editor-assets/icon.svg";', /Legacy asset/],
  ]) {
    write("lazy.js", code);
    await assert.rejects(checkHosted(dir), reason);
  }
  write("lazy.js", "export {};");
  write("App.css", 'a { background: url("/editor-assets/file.png") }');
  await assert.rejects(checkHosted(dir), /Non-relative/);
});

test("the clean installer calls the npm JavaScript entry directly for both dependency sets", t => {
  const root = mkdtempSync(join(tmpdir(), "game install "));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const game = join(root, "packages/game");
  mkdirSync(join(game, "build"), { recursive: true });
  const installer = join(game, "build/install-hosted.mjs");
  copyFileSync(join(import.meta.dirname, "build/install-hosted.mjs"), installer);
  for (const file of ["package.json", "package-lock.json"]) {
    copyFileSync(join(import.meta.dirname, "../..", file), join(root, file));
    copyFileSync(join(import.meta.dirname, file), join(game, file));
  }
  const npm = join(root, "npm cli.mjs");
  writeFileSync(npm, `
    import assert from "node:assert/strict";
    import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
    assert.equal(process.argv[2], "ci");
    assert.ok(process.argv.includes("--ignore-scripts"));
    assert.ok(!readFileSync("package-lock.json", "utf8").includes("@powerformer-internal/"));
    mkdirSync("node_modules");
    writeFileSync("node_modules/installed", process.execPath);
  `);
  execFileSync(process.execPath, [installer], { cwd: root, env: { npm_execpath: npm, PATH: "" } });
  for (const dir of [root, game]) {
    assert.equal(readFileSync(join(dir, "node_modules/installed"), "utf8"), process.execPath);
  }
});
