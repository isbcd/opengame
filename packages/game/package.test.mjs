import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { productBasePath, validateManifest } from "@opendesignai/contracts";
import { checkProduct, formatReport } from "@opendesignai/contracts/testing";
import { Window } from "happy-dom";
import { act } from "react";
import { build } from "vite";
import manifest from "@opendesignai/game/open-design.json" with { type: "json" };
import pkg from "./package.json" with { type: "json" };
import { checkDist } from "./check-dist.mjs";

const entry = pkg.name + manifest.od.app.mount.expose.slice(1);

function temporaryDirectory(t) {
  const directory = mkdtempSync(join(tmpdir(), "opengame-package-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

test("the manifest defines /game and maps to a built ESM mount with declarations", async () => {
  assert.deepEqual(validateManifest(manifest), []);
  assert.equal(productBasePath(manifest.name), "/game");
  assert.equal(manifest.version, pkg.version);
  assert.match(readFileSync(new URL(pkg.exports["./App"].types, import.meta.url), "utf8"), /function mount\(/);
  const module = await import(entry);
  assert.deepEqual(Object.keys(module), ["mount"]);
  assert.equal(typeof module.mount, "function");
});

test("the mount displays the shell account, reacts to changes, and cleans up on unmount", async (t) => {
  const window = new Window({ url: "http://localhost/game" });
  Object.assign(globalThis, { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true });
  t.after(async () => {
    await window.close();
    delete globalThis.window;
    delete globalThis.document;
    delete globalThis.IS_REACT_ACT_ENVIRONMENT;
  });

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

test("the artifact scan rejects shared runtimes and browser side effects in lazy chunks", (t) => {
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
    assert.throws(() => checkDist(directory), reason);
  }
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
      build({
        configFile: join(import.meta.dirname, "vite.config.ts"),
        logLevel: "silent",
        build: { lib: { entry: probe }, write: false },
      }),
      (error) => error.message.includes("Legacy Studio, editor, auth, or campaign input") &&
        error.message.includes(file),
    );
  }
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
