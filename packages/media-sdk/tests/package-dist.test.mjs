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
  ]) {
    await access(path.join(distDir, rel));
  }

  // 2. Neutral bundles must NEVER reference node:* built-ins (Cloud/Edge/Browser safe)
  for (const neutralFile of [
    'index.mjs',
    'index.cjs',
    'capabilities.mjs',
    'capabilities.cjs',
    'registry.mjs',
    'registry.cjs',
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
  const cjsCore = require(path.join(distDir, 'index.cjs'));
  const cjsCap = require(path.join(distDir, 'capabilities.cjs'));
  const cjsNode = require(path.join(distDir, 'node.cjs'));
  const cjsReg = require(path.join(distDir, 'registry.cjs'));

  assert.equal(typeof esmCore.createMediaClient, 'function');
  assert.equal(typeof cjsCore.createMediaClient, 'function');
  assert.equal(typeof esmCap.normalizeMediaModel, 'function');
  assert.equal(typeof cjsCap.normalizeMediaModel, 'function');
  assert.ok(esmCap.listKnownModels().length >= 24);
  assert.ok(cjsCap.listKnownModels().length >= 24);
  assert.equal(typeof esmNode.createNodeMediaClient, 'function');
  assert.equal(typeof cjsNode.createNodeMediaClient, 'function');
  assert.equal(typeof esmReg.createMediaRegistry, 'function');
  assert.equal(typeof cjsReg.createMediaRegistry, 'function');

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
      `import { createMediaClient, isMediaSdkError } from '@opendesignai/media-sdk';`,
      `import {`,
      `  AMR_PUBLIC_CATALOG_SNAPSHOT,`,
      `  describeKnownModel,`,
      `  getModelFields,`,
      `  prepareModelParameters,`,
      `  validateModelParameters,`,
      `  type NormalizedMediaModel,`,
      `} from '@opendesignai/media-sdk/capabilities';`,
      `import { createNodeMediaClient, downloadToFile, uploadFile } from '@opendesignai/media-sdk/node';`,
      `import { createMediaRegistry, defaultAmrRegistry } from '@opendesignai/media-sdk/registry';`,
      `import type { MediaCatalogModel, VideoGenerateRequest } from '@opendesignai/media-sdk/types';`,
      `export const cloud = createMediaClient({ auth: 'k', registry: defaultAmrRegistry });`,
      `export const desktop = createNodeMediaClient({ auth: async () => 'k', registry: createMediaRegistry() });`,
      `export const hyModel: NormalizedMediaModel | undefined = describeKnownModel('hy-3d-3.6');`,
      `export const hyFields = hyModel ? getModelFields(hyModel, { operation: 'text_to_model' }) : [];`,
      `export const helpers = { downloadToFile, uploadFile, isMediaSdkError, prepareModelParameters, validateModelParameters, AMR_PUBLIC_CATALOG_SNAPSHOT };`,
      `export type Check = [MediaCatalogModel, VideoGenerateRequest];`,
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
          types: ['node'],
          typeRoots: [path.join(repoRoot, 'node_modules', '@types')],
        },
        include: ['consumer.ts'],
      }),
    );
    execFileSync(tscBin, ['-p', tsconfigPath], { cwd: workDir, stdio: 'pipe' });
  }
});
