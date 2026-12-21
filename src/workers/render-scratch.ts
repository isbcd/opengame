import { execFile } from 'node:child_process';
import { mkdtemp, rm, statfs } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import type { Logger } from '../infra/logger.ts';

const run = promisify(execFile);
const GiB = 1024 ** 3;
export const scratchPrefix = 'om-worker-render-';

export async function removeScratch(dir: string, logger?: Logger): Promise<boolean> {
  try {
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
    return true;
  } catch (error) {
    logger?.warn('Render scratch cleanup failed', { dir, error });
    return false;
  }
}

export async function withRenderScratch<T>(base: string, logger: Logger, runJob: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(path.join(base, scratchPrefix));
  try {
    return await runJob(dir);
  } finally {
    await removeScratch(dir, logger);
  }
}

// Disk-backed emptyDir limits are enforced by kubelet, often invisible to statfs.
// Measure allocated blocks without following symlinks or crossing other mounts.
export async function allocatedBytes(base: string): Promise<number> {
  const { stdout } = await run('du', ['-skx', '--', base], { timeout: 5000 });
  const kib = Number(stdout.trim().split(/\s+/)[0]);
  if (!Number.isSafeInteger(kib) || kib < 0) throw new Error('Invalid scratch usage');
  return kib * 1024;
}

export async function checkRenderSpace(base: string, logger: Logger, limit?: number) {
  const fs = await statfs(base);
  const free = fs.bavail * fs.bsize;
  const used = limit === undefined ? undefined : await allocatedBytes(base).catch(error => {
    // A parallel job can remove a file while du walks the volume.
    logger.warn('Render volume usage unavailable', { error });
    return undefined;
  });
  const available = limit === undefined || used === undefined ? free : Math.min(free, limit - used);
  return { free, used, available, low: available < GiB };
}
