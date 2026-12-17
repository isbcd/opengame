import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { injectDeterministicFontFaces } from '@hyperframes/core/fonts/embed';
import { trackFontCacheWrites } from '../../src/infra/font-cache-activity.ts';
import { metricsRegistry, renderPrometheusMetrics } from '../../src/observability/metrics.ts';
import {
  createScratchDiskMonitor,
  DEFAULT_FONT_CACHE_MAX_BYTES,
  measureDirUsage,
  pruneCacheDir,
  relocateFontCacheToDataDir,
  resolveHyperframesFontCacheDir,
  startScratchDiskMonitor,
} from '../../src/observability/scratch-disk.ts';

const WOFF2_BYTES = 64 * 1024;
const FACES_PER_FAMILY = 20;
const quietLogger = { info() {}, warn() {}, error() {}, debug() {} };

/** Serves Google Fonts CSS with many unicode-range subsets, like a CJK family, without network access. */
const fakeGoogleFonts = (async (input: RequestInfo | URL) => {
  const url = String(input instanceof Request ? input.url : input);
  if (url.startsWith('https://fonts.googleapis.com/css2')) {
    const family = new URL(url).searchParams.get('family')!.split(':')[0];
    const faces = Array.from({ length: FACES_PER_FAMILY }, (_, i) => {
      const start = 0x4e00 + i * 16;
      return `@font-face{font-family:'${family}';font-style:normal;font-weight:400;` +
        `src:url(https://fonts.gstatic.com/s/${encodeURIComponent(family)}/${i}.woff2) format('woff2');` +
        `unicode-range:U+${start.toString(16)}-${(start + 15).toString(16)};}`;
    }).join('\n');
    return new Response(faces, { status: 200, headers: { 'content-type': 'text/css' } });
  }
  return new Response(new Uint8Array(WOFF2_BYTES).fill(7), { status: 200 });
}) as typeof fetch;

async function previewWithFont(family: string): Promise<void> {
  const html = `<html><head><style>p{font-family:'${family}'}</style></head><body><p>preview 中文</p></body></html>`;
  await injectDeterministicFontFaces(html, {
    allowSystemFontCapture: false,
    failClosedFontFetch: false,
    fetchImpl: fakeGoogleFonts,
    logger: quietLogger,
  } as Parameters<typeof injectDeterministicFontFaces>[1]);
}

function sampleValue(text: string, name: string, dir: string): number | undefined {
  const line = text.split('\n').find(row => row.startsWith(`${name}{dir="${dir}"}`));
  return line === undefined ? undefined : Number(line.split(' ').pop());
}

describe('scratch disk guard', () => {
  let root: string;
  const savedEnv = {
    HOME: process.env.HOME,
    HYPERFRAMES_FONT_CACHE_DIR: process.env.HYPERFRAMES_FONT_CACHE_DIR,
    HYPERFRAMES_CACHE_DIR: process.env.HYPERFRAMES_CACHE_DIR,
  };

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'scratch-disk-test-'));
    metricsRegistry.resetMetrics();
  });

  afterEach(async () => {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  });

  it('keeps the preview font cache within its budget while the font library keeps adding subsets', async () => {
    // Cloud pods set HOME to the size-limited temporary directory, so the font library caches there.
    const home = path.join(root, 'tmp');
    await mkdir(home, { recursive: true });
    process.env.HOME = home;
    delete process.env.HYPERFRAMES_FONT_CACHE_DIR;
    delete process.env.HYPERFRAMES_CACHE_DIR;
    const fontCacheDir = resolveHyperframesFontCacheDir();
    assert.equal(fontCacheDir, path.join(home, '.cache', 'hyperframes', 'fonts'));

    const budget = 2 * FACES_PER_FAMILY * WOFF2_BYTES;
    let clock = Date.now();
    const monitor = createScratchDiskMonitor({
      tmpDir: home,
      fontCacheDir,
      fontCacheMaxBytes: budget,
      fontCacheMinAgeMs: 0,
      now: () => clock,
    });

    for (let round = 0; round < 6; round += 1) {
      await previewWithFont(`Scratch Probe ${round}`);
      clock += 1_000;
    }
    const grown = await measureDirUsage(fontCacheDir);
    // Precondition: the library alone never removes anything, so the cache exceeds the budget.
    assert.ok(grown.files >= 6 * FACES_PER_FAMILY, `expected the library to cache every subset, got ${grown.files}`);
    assert.ok(grown.bytes > budget, `expected unbounded growth past ${budget}, got ${grown.bytes}`);

    await monitor.tick();
    const trimmed = await measureDirUsage(fontCacheDir);
    assert.ok(trimmed.bytes <= budget, `font cache ${trimmed.bytes} exceeds budget ${budget}`);

    // The newest family survives, so the most recent preview keeps hitting the disk cache.
    const newest = await measureDirUsage(path.join(fontCacheDir, 'scratch-probe-5'));
    assert.equal(newest.files, FACES_PER_FAMILY);

    // A trimmed family downloads again on the next preview instead of failing.
    await previewWithFont('Scratch Probe 0');
    assert.equal((await measureDirUsage(path.join(fontCacheDir, 'scratch-probe-0'))).files, FACES_PER_FAMILY);

    const text = await renderPrometheusMetrics();
    assert.equal(sampleValue(text, 'opengame_tmp_bytes', 'font_cache'), trimmed.bytes);
    assert.ok((sampleValue(text, 'opengame_tmp_bytes', 'tmp') ?? 0) >= trimmed.bytes);
    assert.ok((sampleValue(text, 'opengame_tmp_cache_evicted_bytes_total', 'font_cache') ?? 0) >= grown.bytes - budget);
    assert.equal(sampleValue(text, 'opengame_tmp_scan_timestamp_seconds', 'tmp'), clock / 1000);
  });

  it('removes the oldest files first and never removes recently written files', async () => {
    const dir = path.join(root, 'cache');
    await mkdir(path.join(dir, 'a'), { recursive: true });
    const now = Date.now();
    const files = ['old-1', 'old-2', 'mid', 'fresh'];
    const ages = [3_600_000, 1_800_000, 600_000, 1_000];
    for (const [i, name] of files.entries()) {
      const file = path.join(dir, 'a', name);
      await writeFile(file, Buffer.alloc(8192, 1));
      const at = new Date(now - ages[i]);
      await utimes(file, at, at);
    }
    const perFile = (await measureDirUsage(path.join(dir, 'a'))).bytes / files.length;
    const exists = (name: string) => stat(path.join(dir, 'a', name)).then(() => true, () => false);

    // A budget of one file with a ten-minute grace period stops at the protected files.
    const result = await pruneCacheDir(dir, { maxBytes: 1, minAgeMs: 300_000, nowMs: now });
    assert.equal(result.removedFiles, 3);
    assert.deepEqual(await Promise.all(files.map(exists)), [false, false, false, true]);
    assert.ok(result.remainingBytes >= perFile / 2);
    // The reported remainder includes directory blocks, matching what the kubelet and the gauge measure.
    assert.equal(result.remainingBytes, (await measureDirUsage(dir)).bytes);
    // The directory stays so the font library can keep writing into it.
    assert.ok((await stat(path.join(dir, 'a'))).isDirectory());
  });

  it('leaves a cache within budget untouched and tolerates a missing directory', async () => {
    const dir = path.join(root, 'cache');
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, 'kept'), Buffer.alloc(4096, 1));
    const result = await pruneCacheDir(dir, { maxBytes: 1024 * 1024, minAgeMs: 0 });
    assert.equal(result.removedFiles, 0);
    assert.ok(await stat(path.join(dir, 'kept')));

    assert.deepEqual(await measureDirUsage(path.join(root, 'missing')), { bytes: 0, files: 0, truncated: false });
    const monitor = createScratchDiskMonitor({ tmpDir: path.join(root, 'missing'), fontCacheDir: path.join(root, 'none') });
    await monitor.tick();
    const text = await renderPrometheusMetrics();
    assert.equal(sampleValue(text, 'opengame_tmp_bytes', 'tmp'), 0);
  });

  it('trims a single preview burst as soon as the preview finishes, without waiting for the timer', async () => {
    const fontCacheDir = path.join(root, 'fonts');
    process.env.HYPERFRAMES_FONT_CACHE_DIR = fontCacheDir;
    const budget = FACES_PER_FAMILY * WOFF2_BYTES;
    const monitor = startScratchDiskMonitor({
      tmpDir: root,
      fontCacheDir,
      fontCacheMaxBytes: budget,
      intervalMs: 3_600_000,
    });
    try {
      await monitor.tick();
      // One preview with three families writes about three budgets of subsets in a single call.
      await trackFontCacheWrites(async () => {
        for (const family of ['Burst A', 'Burst B', 'Burst C']) await previewWithFont(family);
        const during = await measureDirUsage(fontCacheDir);
        assert.ok(during.bytes > 2 * budget, `expected the burst to exceed the budget, got ${during.bytes}`);
      });
      const deadline = Date.now() + 5_000;
      let usage = await measureDirUsage(fontCacheDir);
      while (usage.bytes > budget && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 10));
        usage = await measureDirUsage(fontCacheDir);
      }
      assert.ok(usage.bytes <= budget, `font cache ${usage.bytes} still exceeds budget ${budget} after the burst`);
    } finally {
      monitor.stop();
    }
  });

  it('keeps recently written files while a preview is still embedding fonts', async () => {
    const fontCacheDir = path.join(root, 'fonts');
    await mkdir(path.join(fontCacheDir, 'family'), { recursive: true });
    await writeFile(path.join(fontCacheDir, 'family', 'fresh.woff2'), Buffer.alloc(16 * 1024, 1));
    const monitor = createScratchDiskMonitor({ tmpDir: root, fontCacheDir, fontCacheMaxBytes: 1 });
    let release!: () => void;
    const pending = trackFontCacheWrites(() => new Promise<void>(resolve => { release = resolve; }));
    await monitor.tick();
    assert.ok(await stat(path.join(fontCacheDir, 'family', 'fresh.woff2')));
    release();
    await pending;
    await monitor.tick();
    await assert.rejects(stat(path.join(fontCacheDir, 'family', 'fresh.woff2')));
  });

  it('moves the font cache to the pod data directory unless an override is set', () => {
    const env: NodeJS.ProcessEnv = {};
    assert.equal(relocateFontCacheToDataDir('/data', env), path.join('/data', '.cache', 'hyperframes-fonts'));
    assert.equal(env.HYPERFRAMES_FONT_CACHE_DIR, path.join('/data', '.cache', 'hyperframes-fonts'));
    assert.equal(relocateFontCacheToDataDir('/data', { HYPERFRAMES_FONT_CACHE_DIR: '/x' }), '/x');
    assert.equal(relocateFontCacheToDataDir('/data', { HYPERFRAMES_CACHE_DIR: '/c' }), path.join('/c', 'fonts'));
    const unset: NodeJS.ProcessEnv = {};
    assert.equal(relocateFontCacheToDataDir(undefined, unset), resolveHyperframesFontCacheDir({}));
    assert.equal(unset.HYPERFRAMES_FONT_CACHE_DIR, undefined);
  });

  it('leaves headroom below the smallest /tmp emptyDir limit', () => {
    assert.ok(DEFAULT_FONT_CACHE_MAX_BYTES <= 64 * 1024 * 1024 / 2);
  });

  it('does not report scratch gauges before the first scan', async () => {
    const text = await renderPrometheusMetrics();
    assert.equal(sampleValue(text, 'opengame_tmp_bytes', 'tmp'), undefined);
  });

  it('follows explicit font cache overrides used by the font library', () => {
    assert.equal(resolveHyperframesFontCacheDir({ HYPERFRAMES_FONT_CACHE_DIR: '/x/fonts' }, '/home/u'), '/x/fonts');
    assert.equal(resolveHyperframesFontCacheDir({ HYPERFRAMES_CACHE_DIR: '/c' }, '/home/u'), path.join('/c', 'fonts'));
    assert.equal(resolveHyperframesFontCacheDir({}, '/home/u'), path.join('/home/u', '.cache', 'hyperframes', 'fonts'));
  });

  it('reports partial totals when a scan reaches its entry limit', async () => {
    const dir = path.join(root, 'many');
    await mkdir(dir, { recursive: true });
    for (let i = 0; i < 5; i += 1) await writeFile(path.join(dir, String(i)), 'x');
    const usage = await measureDirUsage(dir, { maxEntries: 3 });
    assert.equal(usage.truncated, true);
    assert.equal(usage.files, 3);
  });
});
