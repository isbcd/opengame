import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { access, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const pkgDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = path.resolve(pkgDir, '..', '..');
const distDir = path.join(pkgDir, 'dist');
const require = createRequire(import.meta.url);

async function collectDeclarationFiles(dir) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await collectDeclarationFiles(full)));
    else if (entry.name.endsWith('.d.ts')) out.push(full);
  }
  return out;
}

test('package.json enforces private guardrail with no publishConfig', async () => {
  const pkg = JSON.parse(await readFile(path.join(pkgDir, 'package.json'), 'utf8'));
  assert.equal(pkg.private, true, 'package.json must set "private": true');
  assert.equal(Object.hasOwn(pkg, 'publishConfig'), false, 'package.json must NOT define publishConfig');
  assert.equal(pkg.exports?.['./agent-tools']?.import, './dist/agent-tools.mjs');
  assert.equal(pkg.exports?.['./agent-tools']?.require, './dist/agent-tools.cjs');
  assert.equal(pkg.exports?.['./agent-tools']?.types, './dist/agent-tools/index.d.ts');
  assert.equal(pkg.exports?.['./server']?.import, './dist/server.mjs');
  assert.equal(pkg.exports?.['./server']?.require, './dist/server.cjs');
  assert.equal(pkg.exports?.['./server']?.types, './dist/server/index.d.ts');
  assert.equal(pkg.exports?.['./browser']?.import, './dist/browser.mjs');
  assert.equal(pkg.exports?.['./browser']?.require, './dist/browser.cjs');
  assert.equal(pkg.exports?.['./browser']?.types, './dist/browser/index.d.ts');
  assert.equal(pkg.exports?.['./react']?.import, './dist/react.mjs');
  assert.equal(pkg.exports?.['./react']?.require, './dist/react.cjs');
  assert.equal(pkg.exports?.['./react']?.types, './dist/react/index.d.ts');
  assert.equal(pkg.peerDependenciesMeta?.react?.optional, true);
});

test('built dist artifacts work in both ESM and CJS with zero node:* imports in neutral bundles and cross-bundle error branding', async () => {
  // 1. Verify expected output files and .d.ts declarations exist
  for (const rel of [
    'index.mjs',
    'index.cjs',
    'index.d.ts',
    'capabilities.mjs',
    'capabilities.cjs',
    'capabilities/index.d.ts',
    'types.d.ts',
    'node.mjs',
    'node.cjs',
    'node/index.d.ts',
    'registry.mjs',
    'registry.cjs',
    'registry/index.d.ts',
    'agent-tools.mjs',
    'agent-tools.cjs',
    'agent-tools/index.d.ts',
    'server.mjs',
    'server.cjs',
    'server/index.d.ts',
    'browser.mjs',
    'browser.cjs',
    'browser/index.d.ts',
    'react.mjs',
    'react.cjs',
    'react/index.d.ts',
  ]) {
    await access(path.join(distDir, rel));
  }

  // 2. Neutral & React bundles must NEVER reference node:* built-ins (Cloud/Edge/Browser safe)
  for (const neutralFile of [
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
    const src = await readFile(path.join(distDir, neutralFile), 'utf8');
    assert.equal(/from\s+["']node:|require\(["']node:/.test(src), false, `${neutralFile} must not import node:*`);
  }

  // 3. Emitted .d.ts declarations must NOT contain raw relative `.ts` import specifiers
  const dtsFiles = await collectDeclarationFiles(distDir);
  assert.ok(dtsFiles.length >= 14);
  for (const file of dtsFiles) {
    const src = await readFile(file, 'utf8');
    assert.equal(/(?:from|import)\s+['"]\.{1,2}\/[^'"]+?\.ts['"]/.test(src), false, `${file} must rewrite relative .ts specifiers to .js`);
  }

  // 4. Load ESM & CJS bundles
  const esmCore = await import(pathToFileURL(path.join(distDir, 'index.mjs')).href);
  const esmCap = await import(pathToFileURL(path.join(distDir, 'capabilities.mjs')).href);
  const esmNode = await import(pathToFileURL(path.join(distDir, 'node.mjs')).href);
  const esmReg = await import(pathToFileURL(path.join(distDir, 'registry.mjs')).href);
  const esmAgentTools = await import(pathToFileURL(path.join(distDir, 'agent-tools.mjs')).href);
  const esmServer = await import(pathToFileURL(path.join(distDir, 'server.mjs')).href);
  const esmBrowser = await import(pathToFileURL(path.join(distDir, 'browser.mjs')).href);
  const esmReact = await import(pathToFileURL(path.join(distDir, 'react.mjs')).href);
  const cjsCore = require(path.join(distDir, 'index.cjs'));
  const cjsCap = require(path.join(distDir, 'capabilities.cjs'));
  const cjsNode = require(path.join(distDir, 'node.cjs'));
  const cjsReg = require(path.join(distDir, 'registry.cjs'));
  const cjsAgentTools = require(path.join(distDir, 'agent-tools.cjs'));
  const cjsServer = require(path.join(distDir, 'server.cjs'));
  const cjsBrowser = require(path.join(distDir, 'browser.cjs'));
  const cjsReact = require(path.join(distDir, 'react.cjs'));

  assert.equal(typeof esmCore.createMediaClient, 'function');
  assert.equal(typeof cjsCore.createMediaClient, 'function');
  assert.equal(typeof esmCore.classifyMediaErrorCategory, 'function');
  assert.equal(typeof cjsCore.classifyMediaErrorCategory, 'function');
  assert.equal(typeof esmCore.createMemoryStagingStore, 'function');
  assert.equal(typeof cjsCore.createMemoryStagingStore, 'function');
  assert.equal(typeof esmCore.deliverRemoteOutput, 'function');
  assert.equal(typeof cjsCore.deliverRemoteOutput, 'function');
  assert.equal(typeof esmCore.recoverDelivery, 'function');
  assert.equal(typeof cjsCore.recoverDelivery, 'function');
  assert.equal(typeof esmCap.normalizeMediaModel, 'function');
  assert.equal(typeof cjsCap.normalizeMediaModel, 'function');
  assert.ok(esmCap.listKnownModels().length >= 24);
  assert.ok(cjsCap.listKnownModels().length >= 24);
  assert.equal(typeof esmNode.createNodeHttpFetch, 'function');
  assert.equal(typeof cjsNode.createNodeHttpFetch, 'function');
  assert.equal(typeof esmNode.createNodeMediaClient, 'function');
  assert.equal(typeof cjsNode.createNodeMediaClient, 'function');
  assert.equal(typeof esmNode.downloadToFile, 'function');
  assert.equal(typeof cjsNode.downloadToFile, 'function');
  assert.equal(typeof esmNode.waitForWritableDrain, 'function');
  assert.equal(typeof cjsNode.waitForWritableDrain, 'function');
  assert.equal(typeof esmNode.toNodeMediaHandler, 'function');
  assert.equal(typeof cjsNode.toNodeMediaHandler, 'function');
  assert.equal(typeof esmReg.createMediaRegistry, 'function');
  assert.equal(typeof cjsReg.createMediaRegistry, 'function');
  assert.equal(typeof esmAgentTools.createMediaAgentTools, 'function');
  assert.equal(typeof cjsAgentTools.createMediaAgentTools, 'function');
  assert.equal(typeof esmServer.createMediaServerHandler, 'function');
  assert.equal(typeof cjsServer.createMediaServerHandler, 'function');
  assert.equal(typeof esmBrowser.createMediaFrontendClient, 'function');
  assert.equal(typeof cjsBrowser.createMediaFrontendClient, 'function');
  assert.equal(typeof esmBrowser.createMediaFormController, 'function');
  assert.equal(typeof cjsBrowser.createMediaFormController, 'function');
  assert.equal(typeof esmBrowser.createMediaTaskController, 'function');
  assert.equal(typeof cjsBrowser.createMediaTaskController, 'function');
  assert.equal(typeof esmReact.useMediaGenerator, 'function');
  assert.equal(typeof cjsReact.useMediaGenerator, 'function');
  assert.equal(typeof esmReact.useMediaForm, 'function');
  assert.equal(typeof cjsReact.useMediaForm, 'function');
  assert.equal(typeof esmReact.useMediaTask, 'function');
  assert.equal(typeof cjsReact.useMediaTask, 'function');
  assert.equal(typeof esmReact.useMediaCatalog, 'function');
  assert.equal(typeof cjsReact.useMediaCatalog, 'function');

  // 5. Cross-bundle MediaSdkError recognition via Symbol.for brand
  const nodeClient = esmNode.createNodeMediaClient({ auth: 'tok' });
  let caught;
  try {
    await esmNode.uploadFile(nodeClient, pkgDir); // directory -> throws MediaSdkError from node.mjs bundle
  } catch (err) {
    caught = err;
  }
  assert.ok(caught, 'uploadFile on directory should reject');
  assert.equal(esmCore.isMediaSdkError(caught), true, 'ESM core must recognize MediaSdkError thrown by ESM node bundle');
  assert.equal(cjsCore.isMediaSdkError(caught), true, 'CJS core must recognize MediaSdkError thrown by ESM node bundle');
  assert.equal(caught.code, 'invalid_request');
});

test('external npm-pack consumer compiles strictly under NodeNext and Bundler without allowImportingTsExtensions', async t => {
  const workDir = await mkdtemp(path.join(tmpdir(), 'media-sdk-consumer-'));
  t.after(() => rm(workDir, { recursive: true, force: true }));

  // Pack the package into a real npm tarball and unpack it into consumer/node_modules/@opendesignai/media-sdk
  const tarballName = execFileSync('npm', ['pack', '--pack-destination', workDir, '--silent'], {
    cwd: pkgDir,
    encoding: 'utf8',
  }).trim().split('\n').pop();
  assert.ok(tarballName, 'npm pack must produce a tarball');

  const consumerPkgDir = path.join(workDir, 'node_modules', '@opendesignai', 'media-sdk');
  execFileSync('mkdir', ['-p', consumerPkgDir]);
  execFileSync('tar', ['-xzf', path.join(workDir, tarballName), '--strip-components=1', '-C', consumerPkgDir]);

  await writeFile(
    path.join(workDir, 'consumer.ts'),
    [
      `import {`,
      `  classifyMediaErrorCategory,`,
      `  createMediaClient,`,
      `  createMemoryStagingStore,`,
      `  deliverRemoteOutput,`,
      `  extractRemoteTaskOutput,`,
      `  isMediaSdkError,`,
      `  recoverDelivery,`,
      `  type MediaErrorCategory,`,
      `} from '@opendesignai/media-sdk';`,
      `import { createMediaAgentTools, type AgentListModelsResult } from '@opendesignai/media-sdk/agent-tools';`,
      `import {`,
      `  AMR_PUBLIC_CATALOG_SNAPSHOT,`,
      `  describeKnownModel,`,
      `  getModelFields,`,
      `  prepareModelParameters,`,
      `  validateModelParameters,`,
      `  type NormalizedMediaModel,`,
      `} from '@opendesignai/media-sdk/capabilities';`,
      `import { createNodeHttpFetch, createNodeMediaClient, downloadToFile, toNodeMediaHandler, uploadFile, waitForWritableDrain, type DownloadFileTarget, type DownloadToFileOptions } from '@opendesignai/media-sdk/node';`,
      `import { createMediaServerHandler, type MediaFrontendCancelResponse, type MediaFrontendTaskSnapshot, type MediaServerResolvedOutputSource, type MediaServerTaskSuccessHelpers } from '@opendesignai/media-sdk/server';`,
      `import { createMediaFormController, createMediaFrontendClient, createMediaTaskController, type MediaTaskCancelOptions, type MediaTaskEntry, type MediaUiAction } from '@opendesignai/media-sdk/browser';`,
      `import { useMediaCatalog, useMediaEstimate, useMediaForm, useMediaGenerator, useMediaTask, useMediaVoices } from '@opendesignai/media-sdk/react';`,
      `import { createMediaRegistry, defaultAmrRegistry } from '@opendesignai/media-sdk/registry';`,
      `import type { MediaCatalogModel, VideoGenerateRequest } from '@opendesignai/media-sdk/types';`,
      `export const cloud = createMediaClient({ auth: 'k', registry: defaultAmrRegistry });`,
      `export const desktop = createNodeMediaClient({ auth: async () => 'k', registry: createMediaRegistry() });`,
      `export const agentTools = createMediaAgentTools(cloud, { stagingStore: createMemoryStagingStore() });`,
      `export const bffHandler = createMediaServerHandler({ client: cloud, basePath: '/api/media', backgroundDelivery: true, artifactCacheTtlMs: 30_000 });`,
      `export const closeBff = () => bffHandler.close();`,
      `export const nodeBff = toNodeMediaHandler(bffHandler);`,
      `export const feClient = createMediaFrontendClient({ endpoint: '/api/media' });`,
      `export const feForm = createMediaFormController({ modality: 'image' });`,
      `export const feTask = createMediaTaskController({ client: feClient, storage: false });`,
      `export const feTasks: readonly MediaTaskEntry[] = feTask.getState().tasks;`,
      `export const feCancelOpts: MediaTaskCancelOptions = { remote: true };`,
      `export const feAction: MediaUiAction = 'concurrency_limit';`,
      `export const reactHooks = { useMediaCatalog, useMediaEstimate, useMediaForm, useMediaTask, useMediaVoices, useMediaGenerator };`,
      `export const errCat: MediaErrorCategory = classifyMediaErrorCategory({ code: 'rate_limited', status: 429 });`,
      `export const hyModel: NormalizedMediaModel | undefined = describeKnownModel('hy-3d-3.6');`,
      `export const hyFields = hyModel ? getModelFields(hyModel, { operation: 'text_to_model' }) : [];`,
      `export const downloadTarget: DownloadFileTarget = { kind: 'video', taskId: 'vid_1' };`,
      `export const downloadOpts: DownloadToFileOptions = { authenticated: true };`,
      `export const downloadStructured = () => downloadToFile(desktop, downloadTarget, './clip.mp4');`,
      `export const downloadByUrl = () => downloadToFile(desktop, \`\${desktop.config.mediaApiBase}/videos/tasks/vid_1/content\`, './clip.mp4', downloadOpts);`,
      `export const helpers = { createNodeHttpFetch, downloadToFile, uploadFile, waitForWritableDrain, isMediaSdkError, prepareModelParameters, validateModelParameters, AMR_PUBLIC_CATALOG_SNAPSHOT, deliverRemoteOutput, recoverDelivery, extractRemoteTaskOutput };`,
      `export type Check = [MediaCatalogModel, VideoGenerateRequest, AgentListModelsResult, MediaFrontendTaskSnapshot, MediaFrontendCancelResponse, MediaServerResolvedOutputSource, MediaServerTaskSuccessHelpers, MediaUiAction];`,
    ].join('\n') + '\n',
  );

  const tscBin = path.join(repoRoot, 'node_modules', '.bin', 'tsc');
  for (const mode of [
    { module: 'NodeNext', moduleResolution: 'NodeNext' },
    { module: 'ESNext', moduleResolution: 'Bundler' },
  ]) {
    const tsconfigPath = path.join(workDir, `tsconfig.${mode.moduleResolution}.json`);
    await writeFile(
      tsconfigPath,
      JSON.stringify({
        compilerOptions: {
          target: 'ES2022',
          module: mode.module,
          moduleResolution: mode.moduleResolution,
          strict: true,
          noEmit: true,
          skipLibCheck: false,
          types: ['node', 'react'],
          typeRoots: [path.join(repoRoot, 'node_modules', '@types')],
        },
        include: ['consumer.ts'],
      }),
    );
    execFileSync(tscBin, ['-p', tsconfigPath], { cwd: workDir, stdio: 'pipe' });
  }
});
