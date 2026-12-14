// Run in a clean checkout. Only the browser dependencies are needed for a
// hosted build. The standalone runtime still uses its normal SDK installation.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "../../..");
const game = join(root, "packages/game");
const modules = join(root, "node_modules");
assert.ok(!existsSync(modules) && !existsSync(join(game, "node_modules")), "Use a clean checkout for hosted installation");

const lock = JSON.parse(readFileSync(join(root, "package-lock.json"), "utf8"));
const { overrides } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const project = lock.packages[""];
for (const sdk of ["@powerformer-internal/pilot-sdk", "@powerformer-internal/shelf-sdk"]) {
  assert.ok(Object.hasOwn(project.dependencies, sdk), "Check the standalone SDK dependencies");
  delete project.dependencies[sdk];
  delete lock.packages["node_modules/" + sdk];
}
const gameLock = JSON.parse(readFileSync(join(game, "package-lock.json"), "utf8"));
for (const { packages } of [lock, gameLock]) {
  for (const [name, entry] of Object.entries(packages)) {
    if (!name || entry.inBundle) continue;
    assert.ok(entry.resolved?.startsWith("https://registry.npmjs.org/") && entry.integrity,
      "Hosted installation needs a public, integrity-locked dependency: " + name);
  }
}

const staging = mkdtempSync(join(root, ".game-install-"));
try {
  writeFileSync(join(staging, "package.json"), JSON.stringify({ ...project, private: true, overrides }));
  writeFileSync(join(staging, "package-lock.json"), JSON.stringify(lock));
  for (const cwd of [staging, game]) {
    execFileSync("npm", ["ci", "--ignore-scripts", "--include=dev", "--include=optional",
      "--no-audit", "--no-fund", "--registry=https://registry.npmjs.org/"], { cwd, stdio: "inherit" });
    assert.ok(!existsSync(join(cwd, "node_modules/@powerformer-internal")), "Unexpected standalone SDK");
  }
  renameSync(join(staging, "node_modules"), modules);
} finally {
  rmSync(staging, { recursive: true, force: true });
}
