#!/usr/bin/env node
/**
 * Multi-format builder for `@opendesignai/media-sdk`:
 * - Runtime-agnostic core (`dist/index.{mjs,cjs}`), capabilities (`dist/capabilities.{mjs,cjs}`), registry (`dist/registry.{mjs,cjs}`) & agent-tools (`dist/agent-tools.{mjs,cjs}`): platform=neutral, ZERO node:* imports
 * - Node / Desktop / Backend helpers (`dist/node.{mjs,cjs}`): platform=node, external node:* built-ins
 * - TypeScript declarations (`dist/**\/*.d.ts`) via `tsc -p tsconfig.build.json`
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { build } from 'esbuild';

const pkgDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = path.resolve(pkgDir, '..', '..');
const distDir = path.join(pkgDir, 'dist');

const NEUTRAL_ENTRIES = {
  index: path.join(pkgDir, 'src/index.ts'),
  capabilities: path.join(pkgDir, 'src/capabilities/index.ts'),
  registry: path.join(pkgDir, 'src/registry/index.ts'),
  'agent-tools': path.join(pkgDir, 'src/agent-tools/index.ts'),
  server: path.join(pkgDir, 'src/server/index.ts'),
  browser: path.join(pkgDir, 'src/browser/index.ts'),
};

const REACT_ENTRIES = {
  react: path.join(pkgDir, 'src/react/index.ts'),
};

const NODE_ENTRIES = {
  node: path.join(pkgDir, 'src/node/index.ts'),
};

await fs.rm(distDir, { recursive: true, force: true });
await fs.mkdir(distDir, { recursive: true });

// 1. Neutral bundles (Cloud / Edge / Browser / Node)
await Promise.all([
  build({
    entryPoints: NEUTRAL_ENTRIES,
    outdir: distDir,
    bundle: true,
    format: 'esm',
    target: 'es2022',
    platform: 'neutral',
    mainFields: ['module', 'main'],
    outExtension: { '.js': '.mjs' },
    sourcemap: false,
    minify: false,
    treeShaking: true,
  }),
  build({
    entryPoints: NEUTRAL_ENTRIES,
    outdir: distDir,
    bundle: true,
    format: 'cjs',
    target: 'es2022',
    platform: 'neutral',
    mainFields: ['main', 'module'],
    outExtension: { '.js': '.cjs' },
    sourcemap: false,
    minify: false,
    treeShaking: true,
  }),
]);

// 2. React hooks bundles (peer-external react, zero node:* imports)
await Promise.all([
  build({
    entryPoints: REACT_ENTRIES,
    outdir: distDir,
    bundle: true,
    format: 'esm',
    target: 'es2022',
    platform: 'neutral',
    external: ['react'],
    mainFields: ['module', 'main'],
    outExtension: { '.js': '.mjs' },
    sourcemap: false,
    minify: false,
    treeShaking: true,
  }),
  build({
    entryPoints: REACT_ENTRIES,
    outdir: distDir,
    bundle: true,
    format: 'cjs',
    target: 'es2022',
    platform: 'neutral',
    external: ['react'],
    mainFields: ['main', 'module'],
    outExtension: { '.js': '.cjs' },
    sourcemap: false,
    minify: false,
    treeShaking: true,
  }),
]);

// 3. Node bundles (Desktop / CLI / Node cloud backends)
await Promise.all([
  build({
    entryPoints: NODE_ENTRIES,
    outdir: distDir,
    bundle: true,
    format: 'esm',
    target: 'node20',
    platform: 'node',
    outExtension: { '.js': '.mjs' },
    sourcemap: false,
    minify: false,
    treeShaking: true,
  }),
  build({
    entryPoints: NODE_ENTRIES,
    outdir: distDir,
    bundle: true,
    format: 'cjs',
    target: 'node20',
    platform: 'node',
    outExtension: { '.js': '.cjs' },
    sourcemap: false,
    minify: false,
    treeShaking: true,
  }),
]);

// 3. Emit .d.ts declarations & rewrite relative `.ts` specifiers to `.js` so external TS consumers
//    without `allowImportingTsExtensions` compile cleanly under NodeNext / Bundler / Node16.
const tscBin = path.join(repoRoot, 'node_modules', '.bin', 'tsc');
execFileSync(tscBin, ['-p', path.join(pkgDir, 'tsconfig.build.json')], {
  cwd: pkgDir,
  stdio: 'inherit',
});

async function rewriteDeclarationExtensions(dir) {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await rewriteDeclarationExtensions(full);
    } else if (entry.name.endsWith('.d.ts')) {
      const content = await fs.readFile(full, 'utf8');
      const rewritten = content.replace(/((?:from\s+|import\s*\(?)\s*['"]\.{1,2}\/[^'"]+?)\.ts(['"])/g, '$1.js$2');
      if (rewritten !== content) {
        await fs.writeFile(full, rewritten, 'utf8');
      }
    }
  }
}
await rewriteDeclarationExtensions(distDir);

// 4. Verify neutral & react bundles contain zero node:* specifiers
for (const file of [
  'index.mjs',
  'index.cjs',
  'capabilities.mjs',
  'capabilities.cjs',
  'registry.mjs',
  'registry.cjs',
  'agent-tools.mjs',
  'agent-tools.cjs',
  'server.mjs',
  'server.cjs',
  'browser.mjs',
  'browser.cjs',
  'react.mjs',
  'react.cjs',
]) {
  const code = await fs.readFile(path.join(distDir, file), 'utf8');
  if (/from\s+["']node:|require\(["']node:/.test(code)) {
    throw new Error(`Neutral bundle ${file} must not import node:* built-ins`);
  }
}

// 5. Measure minified gzip sizes
const [coreProbe, capProbe, registryProbe, agentToolsProbe, serverProbe, browserProbe, reactProbe] = await Promise.all([
  build({
    entryPoints: [NEUTRAL_ENTRIES.index],
    bundle: true,
    write: false,
    format: 'esm',
    target: 'es2022',
    platform: 'neutral',
    minify: true,
    treeShaking: true,
  }),
  build({
    entryPoints: [NEUTRAL_ENTRIES.capabilities],
    bundle: true,
    write: false,
    format: 'esm',
    target: 'es2022',
    platform: 'neutral',
    minify: true,
    treeShaking: true,
  }),
  build({
    entryPoints: [NEUTRAL_ENTRIES.registry],
    bundle: true,
    write: false,
    format: 'esm',
    target: 'es2022',
    platform: 'neutral',
    minify: true,
    treeShaking: true,
  }),
  build({
    entryPoints: [NEUTRAL_ENTRIES['agent-tools']],
    bundle: true,
    write: false,
    format: 'esm',
    target: 'es2022',
    platform: 'neutral',
    minify: true,
    treeShaking: true,
  }),
  build({
    entryPoints: [NEUTRAL_ENTRIES.server],
    bundle: true,
    write: false,
    format: 'esm',
    target: 'es2022',
    platform: 'neutral',
    minify: true,
    treeShaking: true,
  }),
  build({
    entryPoints: [NEUTRAL_ENTRIES.browser],
    bundle: true,
    write: false,
    format: 'esm',
    target: 'es2022',
    platform: 'neutral',
    minify: true,
    treeShaking: true,
  }),
  build({
    entryPoints: [REACT_ENTRIES.react],
    bundle: true,
    write: false,
    format: 'esm',
    target: 'es2022',
    platform: 'neutral',
    external: ['react'],
    minify: true,
    treeShaking: true,
  }),
]);

const coreGzipKb = (gzipSync(coreProbe.outputFiles[0].contents).length / 1024).toFixed(2);
const capGzipKb = (gzipSync(capProbe.outputFiles[0].contents).length / 1024).toFixed(2);
const registryGzipKb = (gzipSync(registryProbe.outputFiles[0].contents).length / 1024).toFixed(2);
const agentToolsGzipKb = (gzipSync(agentToolsProbe.outputFiles[0].contents).length / 1024).toFixed(2);
const serverGzipKb = (gzipSync(serverProbe.outputFiles[0].contents).length / 1024).toFixed(2);
const browserGzipKb = (gzipSync(browserProbe.outputFiles[0].contents).length / 1024).toFixed(2);
const reactGzipKb = (gzipSync(reactProbe.outputFiles[0].contents).length / 1024).toFixed(2);
console.log('[@opendesignai/media-sdk build] Done.');
console.log(`  - Core (neutral, minified + gzip):         ${coreGzipKb} KB`);
console.log(`  - Capabilities (neutral, minified + gzip): ${capGzipKb} KB`);
console.log(`  - Registry (neutral, minified + gzip):     ${registryGzipKb} KB`);
console.log(`  - Agent-tools (neutral, minified + gzip):  ${agentToolsGzipKb} KB`);
console.log(`  - Server BFF (neutral, minified + gzip):   ${serverGzipKb} KB`);
console.log(`  - Browser (neutral, minified + gzip):      ${browserGzipKb} KB`);
console.log(`  - React hooks (peer react, min + gzip):    ${reactGzipKb} KB`);
