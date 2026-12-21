import assert from 'node:assert/strict';
import test from 'node:test';
import {
  indexAndWriteBackPilotTurnOutputs,
  setScenarioAccess,
  snapshotWorkflowOutputsBeforeTurn,
} from '../gateway/cloud/scenario-runs.ts';
import { setGameShelfForTesting } from '../gateway/cloud/shelf/client.ts';
import { setLibraryAccess } from '../gateway/cloud/shelf/library-index.ts';
import { chatOutputsFileUrl, reconcilePilotOutputArtifacts } from '../gateway/cloud/shelf/outputs.ts';
import { ScenarioRuns } from '../gateway/scenario-runs.ts';
import { buildScenarioRunProgress, scenarioDeliveryIssues } from '../shared/scenario-delivery.ts';
import { findScenario } from '../shared/scenarios.ts';
import type { ScenarioRecordStore } from '../src/contracts/scenario-store.ts';
import { fixture } from './fixtures.ts';

function memoryScenarioStore(): ScenarioRecordStore {
  const runs = new Map<string, Record<string, unknown>>();
  const receipts = new Map<string, { inputHash: string; result: unknown }>();
  return {
    async list() {
      return [...runs.values()].map(item => structuredClone(item));
    },
    async read(runId) {
      const found = runs.get(runId);
      return found ? structuredClone(found) : null;
    },
    async save(run) {
      runs.set(run.id, structuredClone(run));
    },
    async readReceipt(scope, requestId) {
      const hit = receipts.get(`${scope}:${requestId}`);
      return hit ? structuredClone(hit) : null;
    },
    async writeReceipt(scope, requestId, receipt) {
      receipts.set(`${scope}:${requestId}`, structuredClone(receipt));
    },
    async withLock(work) {
      return work();
    },
    bundles: {
      async saveBundle() { return { storageKey: 'unused' }; },
      async hasBundle() { return false; },
      async readBundleMetadata() { return null; },
      async openBundleStream() { return null; },
    },
  };
}

test('reconcilePilotOutputArtifacts prunes moved _outputs cards and surfaces synthesized deliverables while preserving game cards', () => {
  const chatId = 'chat-reconcile-1';
  const movedUrl = `${chatOutputsFileUrl(chatId, 'assets/bf_hero_base.png')}&v=bf-hero-01`;
  const keptUrl = `${chatOutputsFileUrl(chatId, 'assets/kept_clip.mp4')}&v=clip-01`;
  const chat = {
    id: chatId,
    activeArtifactId: `pilot-asset:${chatId}:assets/bf_hero_base.png`,
    artifacts: [
      {
        id: 'game:g1',
        kind: 'game-project' as const,
        title: 'Unrelated Game',
        projectId: 'g1',
        url: '/play/g1',
        createdAt: 10,
        updatedAt: 10,
        presentedAt: 10,
      },
      {
        id: `pilot-asset:${chatId}:assets/bf_hero_base.png`,
        kind: 'asset-image' as const,
        title: 'Raw Hero Plate',
        filePath: 'assets/bf_hero_base.png',
        url: movedUrl,
        previewUrl: movedUrl,
        createdAt: 20,
        updatedAt: 20,
        presentedAt: 20,
      },
      {
        id: `pilot-asset:${chatId}:assets/kept_clip.mp4`,
        kind: 'asset-video' as const,
        title: 'Kept Promo Clip',
        filePath: 'assets/kept_clip.mp4',
        url: keptUrl,
        previewUrl: keptUrl,
        sizeBytes: 1000,
        createdAt: 30,
        updatedAt: 30,
        presentedAt: 30,
      },
    ],
  };

  const turnArtifactIds = new Set([`pilot-asset:${chatId}:assets/bf_hero_base.png`]);
  const presentedArtifactIds = new Set([`pilot-asset:${chatId}:assets/bf_hero_base.png`]);
  const res = reconcilePilotOutputArtifacts({
    chat,
    committedRevision: '12',
    outputsBeforeTurn: new Map(),
    turnArtifactIds,
    presentedArtifactIds,
    listedFiles: [
      { path: 'assets/bf01_hero_poster.png', size: 2800000, etag: 'e1' },
      { path: 'assets/pdp_hero_banner.png', size: 1500000, etag: 'e2' },
      { path: 'assets/bf_sales_film.mp4', size: 3200000, etag: 'e3' },
      { path: 'assets/kept_clip.mp4', size: 1200, etag: 'e4' },
      { path: 'assets/notes.json', size: 120, etag: 'e5' },
      { path: 'README.md', size: 80, etag: 'e6' },
    ],
  });

  assert.equal(res.changed, true);
  assert.deepEqual(res.prunedIds, [`pilot-asset:${chatId}:assets/bf_hero_base.png`]);
  assert.deepEqual(res.addedIds, [
    `pilot-asset:${chatId}:assets/bf01_hero_poster.png`,
    `pilot-asset:${chatId}:assets/bf_sales_film.mp4`,
    `pilot-asset:${chatId}:assets/pdp_hero_banner.png`,
  ]);
  assert.ok(!chat.artifacts.some(item => item.filePath === 'assets/bf_hero_base.png'));
  assert.ok(chat.artifacts.some(item => item.id === 'game:g1'));
  const kept = chat.artifacts.find(item => item.filePath === 'assets/kept_clip.mp4');
  assert.equal(kept?.title, 'Kept Promo Clip', 'existing rich metadata is preserved');
  assert.equal(kept?.sizeBytes, 1200);
  const poster = chat.artifacts.find(item => item.filePath === 'assets/bf01_hero_poster.png');
  assert.equal(poster?.kind, 'asset-image');
  assert.match(poster?.url ?? '', /path=assets%2Fbf01_hero_poster\.png.*&v=rev-12/);
  const video = chat.artifacts.find(item => item.filePath === 'assets/bf_sales_film.mp4');
  assert.equal(video?.kind, 'asset-video');
  assert.ok(!chat.artifacts.some(item => item.filePath === 'assets/notes.json' || item.filePath === 'README.md'));
  assert.ok(!turnArtifactIds.has(`pilot-asset:${chatId}:assets/bf_hero_base.png`));
  assert.ok(presentedArtifactIds.has(`pilot-asset:${chatId}:assets/bf01_hero_poster.png`));
  assert.equal(chat.activeArtifactId, `pilot-asset:${chatId}:assets/pdp_hero_banner.png`);
});

test('interrupted workflow turn preserves unsettled _outputs baseline so resumed turn writes back prior deliverables and reconciles cards', () => fixture(async store => {
  const scenario = findScenario('black-friday')!;
  const records = memoryScenarioStore();
  const runs = new ScenarioRuns(store.directory, undefined, undefined, records);
  const { run } = await runs.create({
    scenarioId: 'black-friday',
    requestId: 'req-create-kinto-resume-test',
    brief: { pageUrl: 'https://kinto-usa.com/products/20931' },
  });

  const POSTER_1_ID = 'aaaa1111-1111-4111-8111-111111111111';
  const POSTER_1_VER = 'aaaa1111-1111-4111-8111-111111111112';
  const BANNER_ID = 'aaaa2222-2222-4222-8222-222222222221';
  const BANNER_VER = 'aaaa2222-2222-4222-8222-222222222222';
  const VIDEO_ID = 'aaaa3333-3333-4333-8333-333333333331';
  const VIDEO_VER = 'aaaa3333-3333-4333-8333-333333333332';

  const assetMeta: Record<string, { name: string; modality: 'image' | 'video'; createdAt: number }> = {
    [`${POSTER_1_ID}:${POSTER_1_VER}`]: { name: 'bf01_hero_poster.png', modality: 'image', createdAt: 100 },
    [`${BANNER_ID}:${BANNER_VER}`]: { name: 'pdp_hero_banner.png', modality: 'image', createdAt: 110 },
    [`${VIDEO_ID}:${VIDEO_VER}`]: { name: 'bf_sales_film.mp4', modality: 'video', createdAt: 220 },
  };
  const receiptByPath: Record<string, { assetId: string; versionId: string }> = {
    'assets/bf01_hero_poster.png': { assetId: POSTER_1_ID, versionId: POSTER_1_VER },
    'assets/pdp_hero_banner.png': { assetId: BANNER_ID, versionId: BANNER_VER },
    'assets/bf_sales_film.mp4': { assetId: VIDEO_ID, versionId: VIDEO_VER },
  };

  let shelfRevision = '2';
  let shelfFiles: Array<{ path: string; size: number; etag: string }> = [
    { path: 'assets/bf_hero_base.png', size: 4000, etag: 'etag-raw-1' },
    { path: 'assets/bf01_hero_poster.png', size: 2800, etag: 'etag-p1' },
    { path: 'assets/pdp_hero_banner.png', size: 1500, etag: 'etag-banner' },
  ];

  setGameShelfForTesting({
    async list({ revision }: { revision?: string }) {
      if (revision === '1') return { revision: '1', entries: [] };
      return { revision: shelfRevision, entries: shelfFiles.map(file => ({ kind: 'file' as const, ...file })) };
    },
  } as never);
  setLibraryAccess(store.directory, {
    async index({ files }) {
      return {
        receipts: files
          .filter(file => receiptByPath[file.path])
          .map(file => ({
            path: file.path,
            status: 'confirmed' as const,
            ...receiptByPath[file.path],
          })),
      };
    },
    async queueCancelledOutputs() {},
  });
  setScenarioAccess(store.directory, {
    records,
    designStudioEnabled: false,
    publicOrigin: 'https://studio.example.com',
    async resolveAsset({ assetId, versionId }) {
      const meta = assetMeta[`${assetId}:${versionId}`];
      if (!meta) return null;
      return {
        asset: { id: assetId, name: meta.name, modality: meta.modality } as never,
        version: { id: versionId, createdAt: meta.createdAt } as never,
      };
    },
  });

  const chatId = 'chat-interrupted-resume';
  const staleRawUrl = `${chatOutputsFileUrl(chatId, 'assets/bf_hero_base.png')}&v=raw-1`;
  const chat: any = {
    id: chatId,
    title: 'kinto-usa.com',
    engine: 'pilot',
    state: 'running',
    createdAt: 50,
    updatedAt: 50,
    remote: {
      session: {
        id: 'sess-1',
        mounts: [{ projectId: '_outputs', shelfProjectId: 'shelf-out-kinto', access: 'rw' }],
      },
    },
    messages: [
      {
        id: 'u-1',
        role: 'user',
        text: 'Generate full campaign kit for https://kinto-usa.com/products/20931',
        attachments: [{ kind: 'workflow', id: 'black-friday', runId: run.id, title: scenario.title }],
        createdAt: 50,
      },
    ],
    artifacts: [
      {
        id: `pilot-asset:${chatId}:assets/bf_hero_base.png`,
        kind: 'asset-image',
        title: 'Raw Hero Plate',
        filePath: 'assets/bf_hero_base.png',
        url: staleRawUrl,
        previewUrl: staleRawUrl,
        createdAt: 90,
        updatedAt: 90,
        presentedAt: 90,
      },
    ],
    activeArtifactId: `pilot-asset:${chatId}:assets/bf_hero_base.png`,
  };

  try {
    // Turn 1 starts before `_outputs` project exists; baseline is empty.
    const t1Baseline = await snapshotWorkflowOutputsBeforeTurn(store.directory, chat, 'u-1', 'req-turn-1');
    assert.equal(t1Baseline?.size, 0);

    // During Turn 1, Pilot creates `_outputs` and writes posters, then times out / cancels.
    chat.remote.outputsShelfProjectId = 'shelf-out-kinto';
    // Interim `onCancelled` callback (`skipWriteback: true`) must not drop the baseline.
    await indexAndWriteBackPilotTurnOutputs({
      directory: store.directory,
      chat,
      hasPilotStop: true,
      setCancelledOutputs: () => {},
      turnStartedAt: 50,
      turnUserMessageId: 'u-1',
      pilotRequestId: 'req-turn-1',
      outcome: { state: 'cancelled' },
      skipWriteback: true,
    });
    const t1End = await indexAndWriteBackPilotTurnOutputs({
      directory: store.directory,
      chat,
      hasPilotStop: true,
      setCancelledOutputs: () => {},
      turnStartedAt: 50,
      turnUserMessageId: 'u-1',
      pilotRequestId: 'req-turn-1',
      outcome: { state: 'cancelled' },
    });
    assert.equal(t1End.chatMutated, true);
    assert.deepEqual(chat.remote.workflowOutputsUnsettledBaseline, { empty: true });

    // Turn 2 (`Continue`) moves raw plate to `.components/`, adds `bf_sales_film.mp4`, and emits social summary.
    shelfRevision = '3';
    shelfFiles = [
      { path: '.components/bf_hero_base.png', size: 4000, etag: 'etag-raw-1' },
      { path: 'assets/bf01_hero_poster.png', size: 2800, etag: 'etag-p1' },
      { path: 'assets/pdp_hero_banner.png', size: 1500, etag: 'etag-banner' },
      { path: 'assets/bf_sales_film.mp4', size: 3200, etag: 'etag-vid' },
    ];
    chat.messages.push(
      { id: 'u-2', role: 'user', text: 'Continue', createdAt: 200 },
      {
        id: 'a-2',
        role: 'assistant',
        text: [
          'All deliverables ready.',
          '```opendesign-workflow-summary',
          JSON.stringify({
            brandName: 'KINTO',
            productName: 'TRAVEL TUMBLER 350ml',
            socialPosts: [{ platform: 'xiaohongshu', title: 'KINTO 随行杯', body: '65℃ 保温 6 小时', hashtags: ['KINTO'] }],
          }),
          '```',
        ].join('\n'),
        createdAt: 250,
      },
    );

    const t2Baseline = await snapshotWorkflowOutputsBeforeTurn(store.directory, chat, 'u-2', 'req-turn-2');
    assert.equal(t2Baseline?.size, 0, 'resumed turn restores the carried pre-interruption empty baseline');

    // Even if Turn 2 reported no new `_outputs` revision in `outcome.revisions`, unsettled baseline still indexes & reconciles!
    const t2End = await indexAndWriteBackPilotTurnOutputs({
      directory: store.directory,
      chat,
      setCancelledOutputs: () => {},
      turnStartedAt: 200,
      turnUserMessageId: 'u-2',
      pilotRequestId: 'req-turn-2',
      outcome: { state: 'idle', revisions: {} },
    });
    assert.equal(t2End.chatMutated, true);
    assert.equal(chat.remote.workflowOutputsUnsettledBaseline, undefined, 'cleared after settled idle turn');

    // Moved raw plate card was pruned; all 3 final deliverables have working preview cards.
    assert.ok(!chat.artifacts.some((a: any) => a.filePath === 'assets/bf_hero_base.png'));
    assert.deepEqual(
      chat.artifacts.map((a: any) => a.filePath).sort(),
      ['assets/bf01_hero_poster.png', 'assets/bf_sales_film.mp4', 'assets/pdp_hero_banner.png'],
    );

    // All 4 Ads Studio steps (`product-images`, `detail-page`, `sales-film`, `social`) wrote back cleanly!
    const saved = (await runs.get(run.id)).run;
    assert.equal(saved.pool.filter(item => item.stepId === 'product-images').length, 1);
    assert.equal(saved.pool.filter(item => item.stepId === 'detail-page').length, 1);
    assert.equal(saved.pool.filter(item => item.stepId === 'sales-film').length, 1);
    assert.equal(saved.steps.social.iterations.length, 1);
    assert.deepEqual(scenarioDeliveryIssues(saved, scenario), []);
    assert.equal(buildScenarioRunProgress(saved, scenario, { agentState: 'idle', agentSync: 'verified' }).lifecycle, 'completed');

    // Turn 3 after user deletes a pool item must NOT resurrect previously synced Turn 1/2 assets.
    const posterPoolItem = saved.pool.find(item => item.stepId === 'product-images')!;
    await runs.removePool({ runId: run.id, expectedRevision: saved.revision, poolItemId: posterPoolItem.id, requestId: 'req-del-1' });
    chat.messages.push({ id: 'u-3', role: 'user', text: 'Minor wording tweak', createdAt: 300 });
    const t3Baseline = await snapshotWorkflowOutputsBeforeTurn(store.directory, chat, 'u-3', 'req-turn-3');
    assert.equal(t3Baseline?.size, 4, 'settled chat snapshots current Shelf state cleanly');
    await indexAndWriteBackPilotTurnOutputs({
      directory: store.directory,
      chat,
      setCancelledOutputs: () => {},
      turnStartedAt: 300,
      turnUserMessageId: 'u-3',
      pilotRequestId: 'req-turn-3',
      outcome: { state: 'idle', revisions: { 'shelf-out-kinto': '3' } },
    });
    const afterT3 = (await runs.get(run.id)).run;
    assert.equal(afterT3.pool.filter(item => item.stepId === 'product-images').length, 0, 'deleted pool item stays deleted');
  } finally {
    setGameShelfForTesting(undefined);
    setLibraryAccess(store.directory, undefined);
    setScenarioAccess(store.directory, undefined);
  }
}));
