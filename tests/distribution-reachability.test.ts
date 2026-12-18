import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';
import { RUNTIME_DIRECTORIES, RUNTIME_ROOT_FILES } from '../desktop/scripts/stage-app.mjs';
import { distributionFiles } from '../scripts/distribution.ts';
import { isHostedOnlyFile } from '../scripts/local-package-manifest.mjs';

const root = path.resolve(import.meta.dirname, '..');
const CODE = /\.(?:[cm]?[jt]s)$/;
const MEDIA = /\.(?:mp4|motion|gif|png|jpe?g|webp)$/i;

// Value imports only: `import type`, `export type` and `import { type A }` are erased at runtime.
// Literal dynamic imports count, because they load on a runtime path (for example rendering).
const STATIC_IMPORT = /(?:^|[\n;])[ \t]*(import|export)[ \t]+(?!type[ \t{])([^'";]*?)[ \t]*from[ \t]*['"](\.{1,2}\/[^'"]+)['"]/g;
const SIDE_EFFECT_IMPORT = /(?:^|[\n;])[ \t]*import[ \t]*['"](\.{1,2}\/[^'"]+)['"]/g;
const DYNAMIC_IMPORT = /\bimport\([ \t]*['"](\.{1,2}\/[^'"]+)['"][ \t]*\)/g;

function typeOnlyClause(clause: string) {
  const named = clause.trim().match(/^\{([^}]*)\}$/);
  if (!named) return false;
  const parts = named[1].split(',').map(part => part.trim()).filter(Boolean);
  return parts.length > 0 && parts.every(part => /^type\s/.test(part));
}

function valueImports(source: string): string[] {
  const specifiers: string[] = [];
  for (const match of source.matchAll(STATIC_IMPORT)) if (!typeOnlyClause(match[2])) specifiers.push(match[3]);
  for (const match of source.matchAll(SIDE_EFFECT_IMPORT)) specifiers.push(match[1]);
  for (const match of source.matchAll(DYNAMIC_IMPORT)) specifiers.push(match[1]);
  return specifiers;
}

// Edges that only run from a source checkout. Packaging (`npm run package:*`) builds from the
// repository and loads the full check suite and the game template publisher lazily.
const SOURCE_CHECKOUT_ONLY_EDGES = new Set([
  'scripts/package.ts -> scripts/check.ts',
  'scripts/package.ts -> scripts/game-template-publication.ts',
]);

/** Follows value imports from every entry and returns reachable imports whose target is not shipped. */
async function unshippedReachableImports(shipped: ReadonlySet<string>, entries: readonly string[]) {
  const seen = new Set<string>();
  const missing = new Set<string>();
  const queue = [...entries];
  while (queue.length) {
    const file = queue.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    const source = await readFile(path.join(root, file), 'utf8');
    for (const specifier of valueImports(source)) {
      const target = path.posix.normalize(path.posix.join(path.posix.dirname(file), specifier));
      // Generated or optional files that do not exist in the checkout are covered by their own checks.
      if (!existsSync(path.join(root, target))) continue;
      const edge = `${file} -> ${target}`;
      if (!shipped.has(target)) {
        if (!SOURCE_CHECKOUT_ONLY_EDGES.has(edge)) missing.add(edge);
      } else if (CODE.test(target)) {
        queue.push(target);
      }
    }
  }
  return { reachable: seen, missing: [...missing].sort() };
}

/**
 * Root-level files, scripts and Skill helpers are the ways an installed app or Agent starts code.
 * Shipped `tracking/` modules are a library that browser and Node hosts load on their own.
 */
function entryFiles(shipped: Iterable<string>) {
  return [...shipped].filter(file => CODE.test(file) && !file.endsWith('.d.ts')
    && (!file.includes('/') || /^(?:scripts|skills|tracking)\//.test(file)));
}

async function desktopStagedFiles() {
  const files = new Set<string>();
  for (const file of RUNTIME_ROOT_FILES) if (existsSync(path.join(root, file))) files.add(file);
  async function walk(directory: string) {
    for (const entry of await readdir(path.join(root, directory), { withFileTypes: true })) {
      // Mirrors stageDesktopApp's copy filter.
      if (['node_modules', '.git', '__tests__'].includes(entry.name)) continue;
      const file = `${directory}/${entry.name}`;
      if (entry.isDirectory()) await walk(file);
      else if (!/\.(?:test|spec)\.[cm]?[jt]sx?$/.test(entry.name) && !isHostedOnlyFile(file)) files.add(file);
    }
  }
  for (const directory of RUNTIME_DIRECTORIES) if (existsSync(path.join(root, directory))) await walk(directory);
  return files;
}

describe('packaged runtime import closure', () => {
  for (const profile of ['phase1', 'legacy', 'opendesign']) {
    it(`ships every module reachable from the ${profile} distribution entries`, async () => {
      const shipped = new Set(await distributionFiles(profile, file => !MEDIA.test(file)));
      const entries = entryFiles(shipped);
      for (const entry of ['mcp.ts', 'server.ts', 'preview.ts']) assert.ok(entries.includes(entry), `${entry} is an entry`);
      const { reachable, missing } = await unshippedReachableImports(shipped, entries);
      assert.ok(reachable.has('game-projects.ts') && reachable.has('gateway/super-agent.ts'), 'the local server graph is followed');
      assert.deepEqual(missing, [], 'reachable imports missing from the distribution list');
    });
  }

  it('stages every module reachable from the desktop app-server entries', async () => {
    const staged = await desktopStagedFiles();
    // The sidecar starts server.ts and Agents start mcp.ts; `scripts/` is copied whole, so only the
    // root files desktop selects and Skill helpers are entries. Scripts they reach are still followed.
    const entries = [...staged].filter(file => CODE.test(file)
      && ((RUNTIME_ROOT_FILES as readonly string[]).includes(file) || /^(?:skills|tracking)\//.test(file)));
    const { reachable, missing } = await unshippedReachableImports(staged, entries);
    assert.ok(reachable.has('mcp.ts') && reachable.has('server.ts'));
    assert.deepEqual(missing, [], 'reachable imports missing from desktop/scripts/stage-app.mjs');
  });

  it('treats type-only imports as erased and literal dynamic imports as reachable', () => {
    assert.deepEqual(valueImports([
      "import type { A } from './a.ts';",
      "import { type B, type C } from './b.ts';",
      "export type { D } from './d.ts';",
      "import { e, type F } from './e.ts';",
      "export { g } from './g.ts';",
      "import './h.ts';",
      "const { i } = await import('./i.ts');",
      'import {\n  j,\n  k,\n} from "./j.ts";',
    ].join('\n')), ['./e.ts', './g.ts', './j.ts', './h.ts', './i.ts']);
  });
});
