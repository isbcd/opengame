import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { test } from "node:test";
import postcss from "postcss";
import { downloadVerifiedBytes, mediaOrigin, mediaPrefix } from "../../../../../shared/repository-media.ts";
import lock from "../../../media.lock.json" with { type: "json" };

test("media aliases keep the attribution of the original artwork", () => {
  const figure = lock.files.find(file => file.path.endsWith("/genre-figure-strategy.webp"));
  const cover = lock.files.find(file => file.path.endsWith("/genre-strategy.webp"));
  assert.equal(cover.url, figure.url);
  assert.match(cover.license, /art\/SOURCES\.md/);
  const licenses = new Map();
  for (const { url, license, path } of lock.files) {
    if (licenses.has(url)) assert.equal(license, licenses.get(url), path);
    licenses.set(url, license);
  }
});

test("the npm build references the staged media objects and no inline Studio samples", async t => {
  const output = mkdtempSync(join(tmpdir(), "game-media-"));
  t.after(() => rmSync(output, { recursive: true, force: true }));
  execFileSync(process.execPath, ["build/prepare-media.mjs", output]);
  const staged = JSON.parse(readFileSync(join(output, "manifest.json"), "utf8"));
  assert.deepEqual(staged, lock);
  const dist = dirname(fileURLToPath(import.meta.resolve("@opendesignai/game/App")));
  assert.deepEqual(JSON.parse(readFileSync(join(dist, "notices/media.lock.json"), "utf8")), lock);
  const files = readdirSync(dist, { recursive: true });
  const urls = new Set();
  const maskSelectors = new Set();
  for (const name of files) {
    assert.doesNotMatch(name, /\.(?:svg|webp|avif|m4a)$/);
    if (!/\.(?:js|css)$/.test(name)) continue;
    const text = readFileSync(join(dist, name), "utf8");
    if (name.endsWith(".css")) {
      postcss.parse(text).walkDecls(/^(?:-webkit-)?mask(?:-image)?$/, decl => {
        if (!decl.value.includes("url(")) return;
        assert.ok(!decl.value.includes(mediaOrigin), decl.prop);
        assert.match(decl.value, /url\(["']?data:image\/svg\+xml/);
        maskSelectors.add(decl.parent.selector);
      });
    }
    assert.ok(!/data:(?:image\/(?:webp|avif)|audio\/[^;,]+);base64,[\w+/]{100}/.test(text), name);
    for (const [url] of text.matchAll(/https:\/\/releases\.open-design\.ai\/open-game\/media\/sha256\/[\da-f]+\.(?:svg|webp)/g)) {
      urls.add(url);
    }
  }
  const selectors = [...maskSelectors].join("\n");
  assert.match(selectors, /\.om-opendesign-mark\b/);
  assert.match(selectors, /\.om-game-board-thumb-placeholder\b/);
  assert.deepEqual(urls, new Set(lock.files.map(file => file.url)));
  const fetcher = async url => new Response(readFileSync(join(output, new URL(url).pathname)));
  for (const file of staged.files) {
    const ext = file.contentType === "image/webp" ? "webp" : "svg";
    assert.equal(file.url, mediaOrigin + "/" + mediaPrefix + file.sha256 + "." + ext);
    assert.ok(file.width > 0 && file.height > 0 && file.license);
    await downloadVerifiedBytes(file.url, { ...file, fetcher });
  }
});
