import { lstat, readdir, unlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fontCacheWritesInFlight, onFontCacheIdle } from '../infra/font-cache-activity.ts';
import type { Logger } from '../infra/logger.ts';
import {
  scratchCacheEvictedBytesTotal,
  scratchDirBytes,
  scratchDirFiles,
  scratchDirScanTimestampSeconds,
} from './metrics.ts';

/**
 * Pod-local scratch disk guard for the API process.
 *
 * Cloud pods mount the temporary directory (and `HOME`) on a size-limited emptyDir. Exceeding that
 * limit makes the kubelet evict the pod. Preview font embedding (`@hyperframes/core/fonts/embed`)
 * downloads every Google Fonts woff2 subset it needs into `$HOME/.cache/hyperframes/fonts` and never
 * removes them, so this cache grows with the variety of fonts and text that users preview.
 *
 * The guard keeps that cache off the temporary directory when a larger pod data directory exists,
 * trims it to a byte budget (oldest files first) after every preview burst and on a timer, and
 * records directory usage in gauges. Scrapes only read the gauges.
 */

/** Leaves headroom below the smallest configured `/tmp` emptyDir limit (64Mi) for other scratch files. */
export const DEFAULT_FONT_CACHE_MAX_BYTES = 32 * 1024 * 1024;
export const DEFAULT_SCRATCH_SCAN_INTERVAL_MS = 60_000;
/** While a preview is embedding fonts, files written this recently are kept so it can read them back. */
export const DEFAULT_FONT_CACHE_MIN_AGE_MS = 60_000;
const DEFAULT_MAX_SCAN_ENTRIES = 100_000;

export interface DirUsage {
  readonly bytes: number;
  readonly files: number;
  /** True when the scan stopped at the entry limit, so the totals are lower bounds. */
  readonly truncated: boolean;
}

interface FileEntry {
  readonly file: string;
  readonly bytes: number;
  readonly mtimeMs: number;
}

/** Mirrors the cache root used by `@hyperframes/core` font embedding and compression. */
export function resolveHyperframesFontCacheDir(
  env: NodeJS.ProcessEnv = process.env,
  home: string = os.homedir(),
): string {
  const explicit = env.HYPERFRAMES_FONT_CACHE_DIR;
  if (explicit) return explicit;
  const named = env.HYPERFRAMES_CACHE_DIR;
  return path.join(named ? path.resolve(named) : path.join(home, '.cache', 'hyperframes'), 'fonts');
}

/**
 * Points the font library at the pod data directory when one is configured, so a burst of font
 * downloads lands on that larger volume instead of the size-limited temporary directory.
 * An explicit `HYPERFRAMES_FONT_CACHE_DIR` or `HYPERFRAMES_CACHE_DIR` is kept. Returns the effective directory.
 */
export function relocateFontCacheToDataDir(
  dataDir: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (dataDir && !env.HYPERFRAMES_FONT_CACHE_DIR && !env.HYPERFRAMES_CACHE_DIR) {
    env.HYPERFRAMES_FONT_CACHE_DIR = path.join(path.resolve(dataDir), '.cache', 'hyperframes-fonts');
  }
  return resolveHyperframesFontCacheDir(env);
}

function allocatedBytes(stats: { blocks?: number; size: number }): number {
  // Kubelet accounts emptyDir usage by allocated blocks, like `du`.
  return typeof stats.blocks === 'number' && Number.isFinite(stats.blocks) && stats.blocks >= 0
    ? stats.blocks * 512
    : stats.size;
}

async function walk(
  root: string,
  maxEntries: number,
  onFile: (entry: FileEntry) => void,
): Promise<{ entries: number; truncated: boolean; dirBytes: number }> {
  let entries = 0;
  let dirBytes = 0;
  const stack: string[] = [root];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    let names: string[];
    try {
      names = await readdir(dir);
    } catch {
      continue; // Missing, removed concurrently, or unreadable.
    }
    for (const name of names) {
      if (entries >= maxEntries) return { entries, truncated: true, dirBytes };
      entries += 1;
      const file = path.join(dir, name);
      let stats;
      try {
        stats = await lstat(file);
      } catch {
        continue;
      }
      if (stats.isDirectory()) {
        dirBytes += allocatedBytes(stats);
        stack.push(file);
      } else {
        onFile({ file, bytes: allocatedBytes(stats), mtimeMs: stats.mtimeMs });
      }
    }
  }
  return { entries, truncated: false, dirBytes };
}

/** Sums allocated bytes and file count below `root` without following symbolic links. */
export async function measureDirUsage(
  root: string,
  options: { maxEntries?: number } = {},
): Promise<DirUsage> {
  let bytes = 0;
  let files = 0;
  const result = await walk(root, options.maxEntries ?? DEFAULT_MAX_SCAN_ENTRIES, entry => {
    bytes += entry.bytes;
    files += 1;
  });
  return { bytes: bytes + result.dirBytes, files, truncated: result.truncated };
}

/**
 * Removes the oldest files below `root` until their total is at most `maxBytes`.
 * Files modified within `minAgeMs` are never removed. Directories are left in place because the
 * font library checks for its directory before writing into it.
 */
export async function pruneCacheDir(
  root: string,
  options: { maxBytes: number; minAgeMs?: number; nowMs?: number; maxEntries?: number },
): Promise<{ removedFiles: number; removedBytes: number; remainingBytes: number }> {
  const files: FileEntry[] = [];
  let total = 0;
  const { dirBytes } = await walk(root, options.maxEntries ?? DEFAULT_MAX_SCAN_ENTRIES, entry => {
    files.push(entry);
    total += entry.bytes;
  });
  // Directory blocks stay allocated, so they count against the budget like `measureDirUsage` does.
  total += dirBytes;
  if (total <= options.maxBytes) return { removedFiles: 0, removedBytes: 0, remainingBytes: total };

  const minAgeMs = options.minAgeMs ?? DEFAULT_FONT_CACHE_MIN_AGE_MS;
  // File times carry sub-millisecond precision, so a zero grace period must not compare against the clock.
  const cutoff = minAgeMs > 0 ? (options.nowMs ?? Date.now()) - minAgeMs : Number.POSITIVE_INFINITY;
  files.sort((a, b) => a.mtimeMs - b.mtimeMs);
  let removedFiles = 0;
  let removedBytes = 0;
  for (const entry of files) {
    if (total <= options.maxBytes) break;
    if (entry.mtimeMs > cutoff) break; // Sorted by age: every later file is newer.
    try {
      await unlink(entry.file);
    } catch {
      continue;
    }
    total -= entry.bytes;
    removedFiles += 1;
    removedBytes += entry.bytes;
  }
  return { removedFiles, removedBytes, remainingBytes: total };
}

export interface ScratchDiskMonitorOptions {
  readonly tmpDir?: string;
  readonly fontCacheDir?: string;
  readonly fontCacheMaxBytes?: number;
  readonly fontCacheMinAgeMs?: number;
  readonly intervalMs?: number;
  readonly logger?: Pick<Logger, 'info' | 'warn'>;
  readonly now?: () => number;
}

export interface ScratchDiskMonitor {
  /** Runs one prune-and-measure pass; a call during a pass schedules one more pass after it. */
  tick(): Promise<void>;
  stop(): void;
}

function recordUsage(dir: 'tmp' | 'font_cache', usage: DirUsage, nowMs: number): void {
  scratchDirBytes.set({ dir }, usage.bytes);
  scratchDirFiles.set({ dir }, usage.files);
  scratchDirScanTimestampSeconds.set({ dir }, nowMs / 1000);
}

export function createScratchDiskMonitor(options: ScratchDiskMonitorOptions = {}): ScratchDiskMonitor {
  const tmpDir = options.tmpDir ?? os.tmpdir();
  const fontCacheDir = options.fontCacheDir ?? resolveHyperframesFontCacheDir();
  const fontCacheMaxBytes = options.fontCacheMaxBytes ?? DEFAULT_FONT_CACHE_MAX_BYTES;
  const now = options.now ?? Date.now;
  let active: Promise<void> | null = null;
  let rerun = false;

  const run = async () => {
    try {
      // With no preview embedding fonts, nothing will read the cached files back, so any file may go.
      const minAgeMs = fontCacheWritesInFlight() === 0 ? 0 : options.fontCacheMinAgeMs;
      const pruned = await pruneCacheDir(fontCacheDir, {
        maxBytes: fontCacheMaxBytes,
        minAgeMs,
        nowMs: now(),
      });
      if (pruned.removedBytes > 0) {
        scratchCacheEvictedBytesTotal.inc({ dir: 'font_cache' }, pruned.removedBytes);
        options.logger?.info('Trimmed font cache to its size budget', {
          removedFiles: pruned.removedFiles,
          removedBytes: pruned.removedBytes,
          remainingBytes: pruned.remainingBytes,
        });
      }
      recordUsage('font_cache', await measureDirUsage(fontCacheDir), now());
      recordUsage('tmp', await measureDirUsage(tmpDir), now());
    } catch (error) {
      options.logger?.warn('Scratch disk scan failed', { error });
    }
  };

  const tick = (): Promise<void> => {
    if (active) {
      rerun = true;
      return active;
    }
    active = run().finally(() => {
      active = null;
      if (rerun) {
        rerun = false;
        void tick();
      }
    });
    return active;
  };

  return {
    tick,
    stop() {},
  };
}

/**
 * Starts the guard: one pass now, one whenever the last in-flight preview finishes embedding fonts,
 * and one per interval. The timer never keeps the process alive.
 */
export function startScratchDiskMonitor(options: ScratchDiskMonitorOptions = {}): ScratchDiskMonitor {
  const monitor = createScratchDiskMonitor(options);
  void monitor.tick();
  const stopIdle = onFontCacheIdle(() => {
    void monitor.tick();
  });
  const timer = setInterval(() => {
    void monitor.tick();
  }, options.intervalMs ?? DEFAULT_SCRATCH_SCAN_INTERVAL_MS);
  timer.unref?.();
  return {
    tick: monitor.tick,
    stop() {
      clearInterval(timer);
      stopIdle();
    },
  };
}
