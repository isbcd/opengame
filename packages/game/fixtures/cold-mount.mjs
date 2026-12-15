import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { createServer } from "node:http";
import { once } from "node:events";
import { resolve } from "node:path";
import { gzipSync } from "node:zlib";
import { build } from "esbuild";
import { chromium } from "playwright";
import { sharedSpecifiers } from "../build/hosted.ts";

const root = resolve(process.argv[2]);
const product = JSON.parse(readFileSync(resolve(root, "open-design.json")));
const imports = {};
const shell = new Map();
const peers = [...sharedSpecifiers, "@opendesignai/contracts/testing"];
const modules = await Promise.all(peers.map(async (name, i) => {
  const keys = Object.keys(await import(name)).filter(key => key !== "default" && /^[a-zA-Z_$][\w$]*$/.test(key));
  const id = "/peer-" + i + ".js";
  imports[name] = id;
  shell.set(id, `import {p${i} as m} from "/host.js"; export default m.default; export const {${keys}} = m;`);
  return `export * as p${i} from "${name}";`;
}));
const host = await build({
  stdin: { contents: modules.join("\n"), resolveDir: resolve(import.meta.dirname, "..") },
  write: false, bundle: true, format: "esm", define: { "process.env.NODE_ENV": '"production"' },
});
shell.set("/host.js", host.outputFiles[0].contents);
const files = new Map();
for (const file of readdirSync(resolve(root, "dist"), { recursive: true, withFileTypes: true })) {
  if (!file.isFile()) continue;
  const path = resolve(file.parentPath, file.name);
  const url = path.slice(root.length).replaceAll("\\", "/");
  files.set(url, gzipSync(readFileSync(path), { level: 9 }));
  // Provide the shell's CSS import handling without rewriting product modules.
  if (url.endsWith(".css")) {
    imports[url] = "/style" + url;
    shell.set(imports[url], `const link = document.createElement("link");
      link.rel = "stylesheet"; link.href = ${JSON.stringify(url)};
      await new Promise((ok, fail) => { link.onload = ok; link.onerror = fail; document.head.append(link); });`);
  }
}
const route = "/studios/game";
const pageHtml = `<!doctype html><script type="importmap">${JSON.stringify({ imports })}</script><main></main>`;
const requests = [];
const server = createServer((req, res) => {
  const path = new URL(req.url, "http://localhost").pathname;
  if (path === route) return res.writeHead(200, { "Content-Type": "text/html" }).end(pageHtml);
  if (path === "/lightningcss_node.wasm") return res.writeHead(200, { "Content-Type": "application/wasm" })
    .end(readFileSync(new URL(import.meta.resolve("lightningcss-wasm/lightningcss_node.wasm"))));
  if (shell.has(path)) return res.writeHead(200, { "Content-Type": "text/javascript" }).end(shell.get(path));
  if (!files.has(path)) return res.writeHead(503).end();
  const data = files.get(path);
  requests.push({ path, gzipBytes: data.length });
  const mime = { js: "text/javascript", css: "text/css", json: "application/json", svg: "image/svg+xml" };
  res.writeHead(200, { "Content-Type": mime[path.split(".").at(-1)] ?? "application/octet-stream",
    "Content-Encoding": "gzip", "Content-Length": data.length }).end(data);
});
const browser = await chromium.launch();
try {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = "http://127.0.0.1:" + server.address().port;
  const page = await browser.newPage({ serviceWorkers: "block" });
  await page.route("**/*", r => new URL(r.request().url()).origin === origin ? r.continue() : r.abort());
  page.on("pageerror", error => console.error(error.message));
  await page.goto(origin + route);
  await page.evaluate(async product => {
    const { createFakeHost } = await import("@opendesignai/contracts/testing");
    const { mount } = await import("/dist/App.js");
    await mount(document.querySelector("main"), createFakeHost({ product: product.name }).context());
  }, product);
  await page.locator(".om-super-agent").first().waitFor({ state: "visible" });
  await page.locator('.om-super-agent [contenteditable="true"]:visible, .om-super-agent textarea:visible').first().waitFor({ timeout: 5000 });
  await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
  assert.ok(requests.some(({ path }) => path.includes("GameWorkspace") && path.endsWith(".js")));
  console.log(JSON.stringify({ chromium: browser.version(), route, requests,
    coldGzipBytes: requests.reduce((sum, item) => sum + item.gzipBytes, 0) }, null, 2));
} finally {
  await browser.close();
  server.close();
}
