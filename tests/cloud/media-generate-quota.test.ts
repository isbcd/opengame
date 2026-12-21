import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { processMediaGenerateJob, type PlatformModelGateway } from '../../src/workers/media-generate.ts';
import { assets, assetVersions } from '../../src/db/schema/blobs-assets.ts';
import { FakeLibraryFileStore } from './fake-library-store.ts';
import { createFakeDb, InMemoryStorage, WID_A } from './worker-media-fixtures.ts';

const jobId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

function generationInput() {
  return {
    modality: 'image', mode: 'text-to-image', modelId: 'mock-image-1', prompt: 'quota test', parameters: {}, assetName: 'Quota Test',
  };
}

function quotaDb(executeResults: unknown[], inserted: unknown[]) {
  let claimToken = '';
  const db = createFakeDb({
    selectQueue: [[{ count: 0 }], [{ state: 'running', get claimToken() { return claimToken; } }]],
    onUpdate: (table, values) => {
      const update = values as Record<string, unknown>;
      if (typeof update.claimToken === 'string') {
        claimToken = update.claimToken;
        return [{ id: jobId, workspaceId: WID_A, projectId: null, state: 'running', claimToken, remoteId: null, inputPayload: generationInput() }];
      }
      return [{ id: jobId }];
    },
    onInsert: (_table, values) => {
      inserted.push({ table: _table, values });
      return [values];
    },
  });
  (db as unknown as { execute: (query: unknown) => Promise<unknown> }).execute = async () => executeResults.shift() ?? { rows: [] };
  return db;
}

function gatewayFor(bytes: Buffer, submit: () => void): PlatformModelGateway {
  return {
    providerId: 'opendesign',
    async listMediaModels() { return []; },
    async uploadReference() { return { remoteAssetId: 'reference' }; },
    async submitTask() { submit(); return { remoteTaskId: 'remote' }; },
    async pollTask() {
      return { remoteTaskId: 'remote', status: 'succeeded' as const, outputs: [{ inlineBytes: bytes, mimeType: 'image/png', sizeBytes: bytes.byteLength }] };
    },
    async downloadOutput() { throw new Error('inline output expected'); },
  };
}

function quotaDeps(db: ReturnType<typeof createFakeDb>, tmpBaseDir: string, gateway: PlatformModelGateway) {
  return {
    db, storage: new InMemoryStorage(), eventBus: { publish: async () => 1, subscribe: async () => async () => {} },
    logger: { info() {}, warn() {}, error() {} }, workerId: 'quota-worker', tmpBaseDir, gateway,
    library: new FakeLibraryFileStore(), libraryQuotaHardBlockEnabled: true, libraryQuotaLimitBytes: 10,
    libraryQuotaReservationTtlSec: 1800, libraryQuotaFailOpen: false,
    libraryQuota: { settings: { generationEstimateBytes: { image: 1, video: 1, audio: 1 } } },
  } as never;
}

test('media-generate claim rejects a full generation hold before submit and releases it', async () => {
  const released = [[], { rows: [{ state: 'active', quota_limit_bytes: 10 }] }, { rows: [] }, { rows: [] }, { rows: [] }];
  const inserted: unknown[] = [];
  const db = quotaDb(released, inserted);
  let submits = 0;
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'om-generation-quota-'));
  try {
    await assert.rejects(
      () => processMediaGenerateJob(quotaDeps(db, tmp, gatewayFor(Buffer.from('x'), () => { submits += 1; })), 'generate_media', { jobId, workspaceId: WID_A }),
      (error: unknown) => (error as { code?: string; status?: number }).code === 'LIBRARY_QUOTA_EXCEEDED' && (error as { status?: number }).status === 413,
    );
    assert.equal(submits, 0);
    assert.equal(inserted.some((entry) => (entry as { table?: unknown }).table === assetVersions), false);
    assert.equal(released.length, 0, 'reservation refresh and release were attempted');
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('media-generate rejects oversized actual output before asset_versions and releases its hold', async () => {
  const responses = [[], { rows: [{ state: 'active', quota_limit_bytes: 10 }] }, { rows: [{ id: 'hold' }] }, [], { rows: [{ state: 'active', quota_limit_bytes: 10 }] }, { rows: [] }, { rows: [] }, { rows: [] }];
  const inserted: unknown[] = [];
  const db = quotaDb(responses, inserted);
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'om-generation-quota-'));
  try {
    await assert.rejects(
      () => processMediaGenerateJob(quotaDeps(db, tmp, gatewayFor(Buffer.alloc(20), () => {})), 'generate_media', { jobId, workspaceId: WID_A }),
      (error: unknown) => (error as { code?: string; status?: number }).code === 'LIBRARY_QUOTA_EXCEEDED' && (error as { status?: number }).status === 413,
    );
    assert.equal(inserted.some((entry) => (entry as { table?: unknown }).table === assetVersions), false);
    assert.equal(inserted.some((entry) => (entry as { table?: unknown }).table === assets), false);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});
