import assert from 'node:assert/strict';
import { access, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { createLogger } from '../../src/infra/logger.ts';
import { sweepStaleRenderTempDirs } from '../../src/workers/render-export.ts';
import { checkRenderSpace, scratchPrefix, RENDER_DELAYED, runWithRenderScratch, withRenderScratch } from '../../src/workers/render-scratch.ts';

const SILENT_LOGGER = createLogger({ level: 'error', sink: () => {} });

describe('Render worker scratch isolation', () => {
  it('removes each attempt independently on return, cancellation, timeout and failure', async () => {
    const base = await mkdtemp(path.join(os.tmpdir(), 'render-test-'));
    try {
      let first = '';
      await withRenderScratch(base, SILENT_LOGGER, async dir => {
        first = dir;
        for (const reason of ['cancelled', 'timeout', 'failed']) {
          let second = '';
          await assert.rejects(withRenderScratch(base, SILENT_LOGGER, async other => {
            second = other;
            await writeFile(path.join(other, 'frame.jpg'), 'frame');
            throw new Error(reason);
          }), new RegExp(reason));
          await assert.rejects(access(second), { code: 'ENOENT' });
          await access(first);
        }
      });
      await assert.rejects(access(first), { code: 'ENOENT' });
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });

  it('delays a low-space delivery before the application claims it', async () => {
    let delayed = false;
    const result = await runWithRenderScratch({
      name: 'export_render',
      async moveToDelayed(time, token) {
        assert.ok(time > Date.now());
        assert.equal(token, 'lease');
        delayed = true;
      },
    }, 'lease', 1, SILENT_LOGGER, async () => assert.fail('unexpected claim'), true,
    async () => ({ available: 0, used: 123, free: 999, low: true }));
    assert.equal(delayed, true);
    assert.equal(result, RENDER_DELAYED);
  });

  it('accounts for emptyDir usage even on a larger host filesystem', { skip: process.platform !== 'linux' }, async () => {
    await withRenderScratch(os.tmpdir(), SILENT_LOGGER, async dir => {
      await writeFile(path.join(dir, 'frame.jpg'), Buffer.alloc(65536, 1));
      const space = await checkRenderSpace(dir, SILENT_LOGGER, 1024 ** 3);
      assert.ok(space.used && space.used > 0);
      assert.equal(space.low, true);
      const local = await checkRenderSpace(dir, SILENT_LOGGER);
      assert.equal(local.available, local.free);
    });
  });
});

it('reclaims recent crash residue on a dedicated pod volume but protects shared local work', async () => {
  await withRenderScratch(os.tmpdir(), SILENT_LOGGER, async base => {
    const residue = await mkdtemp(path.join(base, scratchPrefix));
    const unrelated = await mkdtemp(path.join(base, 'other-'));
    assert.equal(await sweepStaleRenderTempDirs(base, SILENT_LOGGER), 0);
    assert.equal(await sweepStaleRenderTempDirs(base, SILENT_LOGGER, true), 1);
    await assert.rejects(access(residue), { code: 'ENOENT' });
    await access(unrelated);
  });
});
