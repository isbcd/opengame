import { writeFileSync } from 'node:fs';
import { resolveFullAppCommit } from '../shared/build-info.ts';
import { studioManifest } from '../src/entrypoints/flow-capabilities.ts';

// Container builds can pass the release commit even when Git metadata is excluded.
const release = process.argv[2]?.trim() || resolveFullAppCommit();
if (!release) throw new Error('Missing Studio build revision');
writeFileSync(new URL('../studio/build/flow-capabilities.json', import.meta.url), JSON.stringify(studioManifest(release)) + '\n');
