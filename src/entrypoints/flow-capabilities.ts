import { readFile } from 'node:fs/promises';
import path from 'node:path';

const capabilities: readonly string[] = [];

export function studioManifest(release: string) {
  if (!/^[a-f0-9]{7,40}$/i.test(release)) throw new Error('Invalid Studio release');
  return { schemaVersion: 1, site: 'studio', release: release.toLowerCase(), capabilities } as const;
}

export async function readStudioManifest(runtimeRoot: string) {
  const data = JSON.parse(await readFile(path.join(runtimeRoot, 'studio/build/flow-capabilities.json'), 'utf8'));
  if (typeof data?.release !== 'string') throw new Error('Missing Studio release');
  const expected = studioManifest(data.release);
  if (data.schemaVersion !== expected.schemaVersion || data.site !== expected.site ||
      JSON.stringify(data.capabilities) !== JSON.stringify(expected.capabilities)) {
    throw new Error('Invalid Studio capabilities');
  }
  return expected;
}
