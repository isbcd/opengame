import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { runtimeEnv } from '../shared/runtime-env.ts';
import { studioManifest } from '../src/entrypoints/flow-capabilities.ts';

const root = new URL('../', import.meta.url);
const head = new URL('.git/HEAD', root);
// The image context includes only the detached HEAD. Worktrees need Git to resolve refs.
const detached = existsSync(head) ? readFileSync(head, 'utf8').trim() : '';
const release = runtimeEnv.raw('appCommit')?.trim() ||
  (/^[a-f0-9]{40}$/i.test(detached) ? detached :
    execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim());

writeFileSync(new URL('studio/build/flow-capabilities.json', root), JSON.stringify(studioManifest(release)) + '\n');
