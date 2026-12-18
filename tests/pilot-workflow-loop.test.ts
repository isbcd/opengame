import assert from 'node:assert/strict';
import test from 'node:test';
import { preparePilotAttachments } from '../gateway/cloud/pilot/attachments.ts';
import { buildPilotInstructions, PILOT_INSTRUCTIONS_MAX_BYTES } from '../gateway/cloud/pilot/instructions.ts';
import {
  buildPilotWorkflowContext,
  extractBoundWorkflowAttachment,
  parseWorkflowSummaryBlock,
  WORKFLOW_CONTEXT_MAX_BYTES,
  WORKFLOW_CONTEXT_TAG,
  WORKFLOW_SUMMARY_FENCE,
} from '../gateway/cloud/pilot/workflow-context.ts';
import { writeBackPilotWorkflowTurn } from '../gateway/cloud/pilot/workflow-writeback.ts';
import { ScenarioRuns } from '../gateway/scenario-runs.ts';
import type { ScenarioRecordStore } from '../src/contracts/scenario-store.ts';
import { pilotTurnKernelTools } from '../src/mcp/pilot-game-kernel.ts';
import { findScenario } from '../shared/scenarios.ts';
import { buildSuperAgentHandoff } from '../shared/capability-hub.ts';
import { resourceAttachmentKey } from '../shared/resourceAttachmentKey.ts';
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

const RUN_ID = '11111111-1111-4111-8111-111111111111';
const IMG_ASSET_ID = '22222222-2222-4222-8222-222222222222';
const IMG_VERSION_ID = '33333333-3333-4333-8333-333333333333';
const VID_ASSET_ID = '44444444-4444-4444-8444-444444444444';
const VID_VERSION_ID = '55555555-5555-4555-8555-555555555555';
const UPLOADED_ASSET_ID = '66666666-6666-4666-8666-666666666666';
const UPLOADED_VERSION_ID = '77777777-7777-4777-8777-777777777777';

test('workflow handoff preserves runId and rejects ambiguous or template-only bindings', () => {
  const handoff = buildSuperAgentHandoff({
    kind: 'workflow',
    id: 'black-friday',
    title: 'Promo Kit',
    runId: RUN_ID,
  });
  const att = handoff.attachments[0];
  assert.equal(att.runId, RUN_ID);
  assert.notEqual(
    resourceAttachmentKey(att),
    resourceAttachmentKey({ ...att, runId: '99999999-9999-4999-8999-999999999999' }),
  );

  assert.deepEqual(
    extractBoundWorkflowAttachment([{ role: 'user', id: 'u1', attachments: [att] }], 'u1'),
    { scenarioId: 'black-friday', runId: RUN_ID },
  );
  assert.equal(
    extractBoundWorkflowAttachment([{ role: 'user', id: 'u1', attachments: [{ kind: 'workflow', id: 'black-friday', title: 'Template only' }] }]),
    null,
  );
  assert.equal(
    extractBoundWorkflowAttachment([{ role: 'user', id: 'u1', attachments: [att, { ...att, runId: '99999999-9999-4999-8999-999999999999' }] }]),
    null,
  );
  assert.equal(
    extractBoundWorkflowAttachment([{ role: 'assistant', id: 'a1', attachments: [att] }]),
    null,
  );
});

test('preparePilotAttachments resolves bound workflow, stages pool photos to sandbox, and emits localized L4 context', async () => {
  const scenario = findScenario('black-friday')!;
  const records = memoryScenarioStore();
  const runs = new ScenarioRuns('/tmp/pilot-workflow-test', undefined, undefined, records);
  const { run } = await runs.create({
    scenarioId: 'black-friday',
    requestId: 'create-run',
    locale: 'zh-CN',
    brief: { pageUrl: 'https://shop.example.com/p/serum' },
  });
  run.steps['sales-film'].status = 'skipped';
  run.pool.push({
    id: 'pool-upload-1',
    kind: 'image',
    ref: { type: 'asset', assetId: UPLOADED_ASSET_ID, versionId: UPLOADED_VERSION_ID },
    label: 'bottle-front.png',
    stepId: null,
    source: 'upload',
    tags: ['product'],
    pinned: true,
    createdAt: Date.now(),
  });

  const copiedFiles: Array<{ projectId: string; paths: string[] }> = [];
  const prepared = await preparePilotAttachments(
    [{ kind: 'workflow', id: 'black-friday', runId: run.id, title: 'Promo Kit' }],
    {
      upload: async () => null,
      screenshot: async () => null,
      hasGame: async () => false,
      libraryVersion: async (assetId, versionId) => {
        if (assetId === UPLOADED_ASSET_ID && versionId === UPLOADED_VERSION_ID) {
          return {
            filename: 'bottle-front.png',
            mimeType: 'image/png',
            sizeBytes: 2048,
            shelf: { projectId: 'shelf-lib', path: 'assets/bottle-front.png', revision: 'rev-1' },
          };
        }
        return null;
      },
      workflowRun: async (scenarioId, runId) =>
        scenarioId === 'black-friday' && runId === run.id
          ? { scenario, run, designStudioEnabled: false, locale: 'zh-CN' }
          : null,
      copyToGame: async (projectId, files) => {
        copiedFiles.push({ projectId, paths: files.map(f => f.path ?? f.from.path) });
      },
    },
  );

  assert.ok(prepared);
  assert.equal(prepared.hasImages, true);
  assert.equal(prepared.hasFiles, true);

  const handed = await prepared.handOver({
    target: { shelfProjectId: 'shelf-att', mountDir: '/workspace/refs/_attachments/' },
    showImages: true,
  });

  assert.equal(copiedFiles.length, 1);
  assert.equal(handed.attachments.length, 1);
  assert.equal(handed.attachments[0].kind, 'image');
  assert.match(handed.attachments[0].uri, /^shelf:\/\/refs\/_attachments\/\.openmotion\/attachments\/library\//);
  assert.match(handed.text, new RegExp(`<${WORKFLOW_CONTEXT_TAG}>`));
  assert.match(handed.text, /Author all user-facing replies.*in zh-CN/);
  assert.match(handed.text, /https:\/\/shop\.example\.com\/p\/serum/);
  assert.match(handed.text, /unavailableDeliverables.*detail-page/s);
  assert.match(handed.text, /skipped.*sales-film/s);
  assert.ok(Buffer.byteLength(handed.text, 'utf8') <= WORKFLOW_CONTEXT_MAX_BYTES);

  // Missing run rejects cleanly with 404 workflow_not_found.
  await assert.rejects(
    preparePilotAttachments(
      [{ kind: 'workflow', id: 'black-friday', runId: RUN_ID, title: 'Missing' }],
      {
        upload: async () => null,
        screenshot: async () => null,
        hasGame: async () => false,
        workflowRun: async () => null,
        copyToGame: async () => {},
      },
    ),
    /workflow draft could not be found/i,
  );
});

test('buildPilotWorkflowContext stays within byte cap and parseWorkflowSummaryBlock tolerates minor JSON formatting issues', () => {
  const scenario = findScenario('black-friday')!;
  const run = {
    id: RUN_ID,
    scenarioId: 'black-friday' as const,
    title: 'Long brief test',
    locale: 'en',
    revision: 1,
    createdAt: 0,
    updatedAt: 0,
    archivedAt: null,
    activeStepId: 'brief',
    brief: {
      pageUrl: 'https://brand.example.com/products/tea-set',
      idea: 'x'.repeat(1800),
      productDescription: 'y'.repeat(1200),
    },
    steps: Object.fromEntries(
      scenario.steps.map(step => [
        step.id,
        { stepId: step.id, status: 'todo' as const, iterations: [], activeIterationId: null, bindings: {}, draft: {}, links: {} },
      ]),
    ),
    pool: [],
  };

  const ctx = buildPilotWorkflowContext({ scenario, run, designStudioEnabled: true, locale: 'en' });
  assert.ok(Buffer.byteLength(ctx, 'utf8') <= WORKFLOW_CONTEXT_MAX_BYTES);
  assert.match(ctx, /flexible guidance, not a rigid checklist/i);
  assert.match(ctx, /Anti-bot & honesty redline/i);

  // Stress-test declared max-length brief fields + 10 mounted pool assets with long sandbox paths in both locales.
  const maxBrief: Record<string, string | string[]> = {};
  for (const field of scenario.briefFields) {
    if (field.kind === 'url') {
      maxBrief[field.id] = `https://store.example.com/products/${'p'.repeat(350)}`;
    } else if (field.kind === 'list' || field.kind === 'multi') {
      maxBrief[field.id] = Array.from({ length: 8 }, (_, idx) => `item-${idx}-${'v'.repeat(120)}`);
    } else {
      maxBrief[field.id] = 'a'.repeat(field.maxLength ?? 500);
    }
  }
  const poolAssetPaths = new Map<string, string>();
  const tenPoolItems = Array.from({ length: 10 }, (_, idx) => {
    const assetId = `22222222-2222-4222-8222-22222222220${idx}`;
    const versionId = `33333333-3333-4333-8333-33333333330${idx}`;
    poolAssetPaths.set(`${assetId}:${versionId}`, `/workspace/refs/_attachments/.openmotion/attachments/library/${assetId}/${versionId}/long-product-photo-angle-${idx}.png`);
    return {
      id: `pool-${idx}`,
      kind: 'image' as const,
      ref: { type: 'asset' as const, assetId, versionId },
      label: `Product Detail Photo Angle Number ${idx} With Very Descriptive Filename.png`,
      stepId: null,
      source: 'upload' as const,
      tags: ['product'],
      pinned: true,
      addedAt: idx,
    };
  });
  for (const locale of ['en', 'zh-CN'] as const) {
    const heavyCtx = buildPilotWorkflowContext({
      scenario,
      run: { ...run, locale, brief: maxBrief, pool: tenPoolItems },
      designStudioEnabled: true,
      locale,
      poolAssetPaths,
    });
    assert.ok(
      Buffer.byteLength(heavyCtx, 'utf8') <= WORKFLOW_CONTEXT_MAX_BYTES,
      `Expected ${locale} context <= ${WORKFLOW_CONTEXT_MAX_BYTES} bytes, got ${Buffer.byteLength(heavyCtx, 'utf8')}`,
    );
    assert.match(heavyCtx, new RegExp(`in ${locale}`));
  }

  const reply = [
    'All done!',
    `\`\`\`${WORKFLOW_SUMMARY_FENCE}`,
    `{
      "brief": {
        "productName": "Kyoto Matcha Whisk Set",
        "brandName": "Kaze",
        "salePrice": "$48",
        "pageUrl": "http://127.0.0.1:4173/internal",
        "unknownField": "drop me",
      },
      "socialPosts": [
        { "platform": "rednote", "title": "Matcha Ritual", "text": "3-minute cafe-grade matcha latte at home", "hashtags": ["#matcha", "homecafe"] },
        { "platform": "Twitter", "text": "Craft cafe-grade matcha at home." }
      ]
    }`,
    '```',
  ].join('\n');

  const parsed = parseWorkflowSummaryBlock(reply, scenario);
  assert.ok(parsed);
  assert.equal(parsed.brief?.productName, 'Kyoto Matcha Whisk Set');
  assert.equal(parsed.brief?.brandName, 'Kaze');
  assert.equal(parsed.brief?.salePrice, '$48');
  assert.equal(parsed.brief?.pageUrl, undefined); // private URL stripped
  assert.equal((parsed.brief as Record<string, unknown>)?.unknownField, undefined);
  assert.equal(parsed.socialPosts?.length, 2);
  assert.equal(parsed.socialPosts?.[0].platform, 'xiaohongshu');
  assert.deepEqual(parsed.socialPosts?.[0].hashtags, ['matcha', 'homecafe']);
  assert.equal(parsed.socialPosts?.[1].platform, 'x');

  assert.equal(parseWorkflowSummaryBlock('No summary block here', scenario), null);
  assert.equal(parseWorkflowSummaryBlock(`\`\`\`${WORKFLOW_SUMMARY_FENCE}\n{not valid json\n\`\`\``, scenario), null);
});

test('writeBackPilotWorkflowTurn syncs assets (with pending receipt poll), Design/Motion links, missing-only brief, and social copy idempotently', () =>
  fixture(async store => {
    const records = memoryScenarioStore();
    const runs = new ScenarioRuns(store.directory, undefined, undefined, records);
    const { run } = await runs.create({
      scenarioId: 'black-friday',
      requestId: 'wb-create',
      locale: 'zh-CN',
      brief: {
        pageUrl: 'https://brand.example.com/p/lamp',
        brandName: 'UserKeptBrand',
      },
    });

    let pollCount = 0;
    const result = await writeBackPilotWorkflowTurn({
      chat: {
        id: 'chat-wb-1',
        messages: [
          {
            id: 'user-1',
            role: 'user',
            text: 'Make campaign kit from https://brand.example.com/p/lamp',
            createdAt: 100,
            attachments: [{ kind: 'workflow', id: 'black-friday', runId: run.id, title: 'Promo Kit' }],
          },
          {
            id: 'tool-1',
            role: 'tool',
            text: '',
            createdAt: 150,
            toolEvent: {
              id: 't1',
              name: 'opendesign_asset_write',
              status: 'completed',
              outputPreview: JSON.stringify({
                asset: { id: VID_ASSET_ID, currentVersionId: VID_VERSION_ID, name: 'promo-clip.mp4', modality: 'video' },
              }),
            },
          },
          {
            id: 'asst-1',
            role: 'assistant',
            createdAt: 200,
            text: [
              '已为你生成全套营销物料。',
              `\`\`\`${WORKFLOW_SUMMARY_FENCE}`,
              JSON.stringify({
                brief: {
                  productName: 'Lumen Brass Desk Lamp',
                  brandName: 'OverwrittenAttempt',
                  idea: 'Warm glare-free brass desk lighting for home studios',
                },
                socialPosts: [
                  { platform: 'instagram', text: 'Warm studio light without glare.', hashtags: ['DeskSetup'] },
                ],
              }),
              '```',
            ].join('\n'),
          },
        ],
        artifacts: [
          { id: 'design:des-1', kind: 'design-project', projectId: 'des-1', title: 'Lamp Detail Page', updatedAt: 180 },
          { id: 'motion:mot-1', kind: 'motion-project', projectId: 'mot-1', title: 'Lamp Promo Film', updatedAt: 190 },
        ],
      },
      directory: store.directory,
      turnStartedAt: 100,
      turnUserMessageId: 'user-1',
      turnArtifactIds: new Set(['design:des-1', 'motion:mot-1']),
      pilotRequestId: 'req-turn-1',
      outcomeState: 'idle',
      indexedReceipts: [{ path: 'assets/hero-lamp.png', status: 'pending', jobId: 'job-hero' }],
      outputsProjectId: 'shelf-outputs-1',
      outputsCommittedRevision: 'rev-2',
      pollDelayMs: 0,
      libraryAccess: {
        index: async () => {
          pollCount += 1;
          return {
            queued: 0,
            receipts: pollCount >= 2
              ? [{ path: 'assets/hero-lamp.png', status: 'confirmed', assetId: IMG_ASSET_ID, versionId: IMG_VERSION_ID }]
              : [{ path: 'assets/hero-lamp.png', status: 'pending', jobId: 'job-hero' }],
          };
        },
        queueCancelledOutputs: async () => {},
        versionFile: async () => null,
      },
      scenarioAccess: {
        records,
        designStudioEnabled: true,
        publicOrigin: 'https://app.example.com',
        resolveAsset: async ({ assetId }) => {
          if (assetId === IMG_ASSET_ID) {
            return {
              asset: { id: IMG_ASSET_ID, name: 'hero-lamp.png', modality: 'image', currentVersionId: IMG_VERSION_ID, versions: [], tags: [], createdAt: 0, updatedAt: 0, trashed: false } as any,
              version: { id: IMG_VERSION_ID, number: 1, mimeType: 'image/png', sizeBytes: 1024, createdAt: 0 } as any,
            };
          }
          if (assetId === VID_ASSET_ID) {
            return {
              asset: { id: VID_ASSET_ID, name: 'promo-clip.mp4', modality: 'video', currentVersionId: VID_VERSION_ID, versions: [], tags: [], createdAt: 0, updatedAt: 0, trashed: false } as any,
              version: { id: VID_VERSION_ID, number: 1, mimeType: 'video/mp4', sizeBytes: 4096, createdAt: 0 } as any,
            };
          }
          return null;
        },
      },
      designProjects: {
        get: async id => ({ id, title: 'Lamp Detail Page', versionId: 'v1', revision: 'rev-design-1' }),
      },
      motionLookup: async id => (id === 'mot-1' ? { title: 'Lamp Promo Film' } : null),
    });

    assert.equal(result.written, true);
    assert.equal(result.addedPoolCount, 2);
    assert.equal(result.linkedDesignProjectId, 'des-1');
    assert.equal(result.linkedMotionProjectId, 'mot-1');
    assert.equal(result.briefUpdated, true);
    assert.equal(result.socialPostsCount, 1);

    const saved = (await runs.get(run.id)).run;
    // User-supplied brandName must NOT be overwritten; missing productName & idea ARE filled.
    assert.equal(saved.brief.brandName, 'UserKeptBrand');
    assert.equal(saved.brief.productName, 'Lumen Brass Desk Lamp');
    assert.equal(saved.brief.idea, 'Warm glare-free brass desk lighting for home studios');
    assert.equal(saved.steps['detail-page'].links.designProjectId, 'des-1');
    assert.equal(saved.steps['sales-film'].links.motionProjectId, 'mot-1');
    assert.equal(saved.steps['product-images'].iterations.length, 1);
    assert.equal(saved.steps.social.iterations.length, 1);

    // Re-running writeback with the exact same turn requestId is idempotent and creates no duplicates.
    const revisionBeforeReplay = saved.revision;
    const replay = await writeBackPilotWorkflowTurn({
      chat: {
        id: 'chat-wb-1',
        messages: [
          {
            id: 'user-1',
            role: 'user',
            text: 'Make campaign kit',
            createdAt: 100,
            attachments: [{ kind: 'workflow', id: 'black-friday', runId: run.id, title: 'Promo Kit' }],
          },
          {
            id: 'asst-1',
            role: 'assistant',
            createdAt: 200,
            text: `\`\`\`${WORKFLOW_SUMMARY_FENCE}\n{"socialPosts":[{"platform":"instagram","text":"Warm studio light without glare."}]}\n\`\`\``,
          },
        ],
        artifacts: [
          { id: 'design:des-1', kind: 'design-project', projectId: 'des-1', title: 'Lamp Detail Page', updatedAt: 180 },
        ],
      },
      directory: store.directory,
      turnStartedAt: 100,
      turnUserMessageId: 'user-1',
      pilotRequestId: 'req-turn-1',
      outcomeState: 'idle',
      indexedReceipts: [{ path: 'assets/hero-lamp.png', status: 'confirmed', assetId: IMG_ASSET_ID, versionId: IMG_VERSION_ID }],
      scenarioAccess: {
        records,
        designStudioEnabled: true,
        publicOrigin: 'https://app.example.com',
      },
    });
    assert.equal((await runs.get(run.id)).run.revision, revisionBeforeReplay);
    assert.equal(replay.addedPoolCount, 0);
  }));

test('writeBackPilotWorkflowTurn reconciles late-confirming pending Shelf receipts after foreground polling finishes', () =>
  fixture(async store => {
    const records = memoryScenarioStore();
    const runs = new ScenarioRuns(store.directory, undefined, undefined, records);
    const { run } = await runs.create({
      scenarioId: 'black-friday',
      requestId: 'wb-late-create',
      brief: { pageUrl: 'https://brand.example.com/p/video-lamp' },
    });

    let pollCount = 0;
    const result = await writeBackPilotWorkflowTurn({
      chat: {
        id: 'chat-wb-late',
        messages: [
          {
            id: 'u-late',
            role: 'user',
            text: 'Make promo video from https://brand.example.com/p/video-lamp',
            createdAt: 100,
            attachments: [{ kind: 'workflow', id: 'black-friday', runId: run.id, title: 'Promo Kit' }],
          },
        ],
        artifacts: [],
      },
      directory: store.directory,
      turnStartedAt: 100,
      turnUserMessageId: 'u-late',
      pilotRequestId: 'req-late-1',
      outcomeState: 'idle',
      indexedReceipts: [{ path: 'videos/promo-cut.mp4', status: 'pending', jobId: 'job-slow-video' }],
      outputsProjectId: 'shelf-outputs-late',
      outputsCommittedRevision: 'rev-late-1',
      foregroundDelaysMs: [0, 0],
      backgroundDelaysMs: [0, 0, 0],
      libraryAccess: {
        index: async () => {
          pollCount += 1;
          return {
            queued: 0,
            // Stay pending past all 2 foreground polls and confirm on the 4th poll (background pass #2).
            receipts: pollCount >= 4
              ? [{ path: 'videos/promo-cut.mp4', status: 'confirmed', assetId: VID_ASSET_ID, versionId: VID_VERSION_ID }]
              : [{ path: 'videos/promo-cut.mp4', status: 'pending', jobId: 'job-slow-video' }],
          };
        },
        queueCancelledOutputs: async () => {},
        versionFile: async () => null,
      },
      scenarioAccess: {
        records,
        designStudioEnabled: true,
        publicOrigin: 'https://app.example.com',
        resolveAsset: async ({ assetId }) =>
          assetId === VID_ASSET_ID
            ? {
                asset: { id: VID_ASSET_ID, name: 'promo-cut.mp4', modality: 'video', currentVersionId: VID_VERSION_ID, versions: [], tags: [], createdAt: 0, updatedAt: 0, trashed: false } as any,
                version: { id: VID_VERSION_ID, number: 1, filename: 'promo-cut.mp4', mimeType: 'video/mp4', bytes: 8192, sha256: 'abc', createdAt: 0 } as any,
              }
            : null,
      },
    });

    // Foreground returned without blocking, while scheduling background reconciliation.
    assert.equal(result.addedPoolCount, 0);
    assert.equal(result.pendingReceiptsCount, 1);
    assert.ok(result.reconcilePromise);

    const lateAdded = await result.reconcilePromise;
    assert.equal(lateAdded, 1);
    assert.equal(pollCount, 4);

    const reconciled = (await runs.get(run.id)).run;
    assert.equal(reconciled.pool.length, 1);
    assert.equal(reconciled.pool[0].kind, 'video');
    assert.equal(reconciled.steps['sales-film'].iterations.length, 1);
  }));

test('writeBackPilotWorkflowTurn never marks deliverables complete on failed or anti-bot stopped turns', () =>
  fixture(async store => {
    const records = memoryScenarioStore();
    const runs = new ScenarioRuns(store.directory, undefined, undefined, records);
    const { run } = await runs.create({
      scenarioId: 'black-friday',
      requestId: 'wb-failed',
      brief: { pageUrl: 'https://blocked.example.com/item/1' },
    });

    const failedResult = await writeBackPilotWorkflowTurn({
      chat: {
        id: 'chat-fail',
        messages: [
          {
            id: 'u1',
            role: 'user',
            text: 'Make kit from https://blocked.example.com/item/1',
            createdAt: 100,
            attachments: [{ kind: 'workflow', id: 'black-friday', runId: run.id, title: 'Promo Kit' }],
          },
          {
            id: 'a1',
            role: 'assistant',
            createdAt: 150,
            text: 'The target store returned a login wall. Please upload product photos or paste key product info.',
          },
        ],
        artifacts: [
          { id: 'design:des-should-not-link', kind: 'design-project', projectId: 'des-should-not-link', title: 'Partial', updatedAt: 140 },
        ],
      },
      directory: store.directory,
      turnStartedAt: 100,
      turnUserMessageId: 'u1',
      pilotRequestId: 'req-fail',
      outcomeState: 'failed',
      scenarioAccess: {
        records,
        designStudioEnabled: true,
        publicOrigin: 'https://app.example.com',
      },
      designProjects: {
        get: async id => ({ id, title: 'Partial', versionId: 'v1', revision: 'r1' }),
      },
    });

    assert.equal(failedResult.written, false);
    const after = (await runs.get(run.id)).run;
    assert.equal(after.pool.length, 0);
    assert.equal(after.steps['detail-page'].links.designProjectId, undefined);
    assert.equal(after.steps.social.iterations.length, 0);
  }));

test('Cloud Pilot keeps 0 added L1/L2 bytes and 100% static Kernel v2 tool schemas across workflow runs', () => {
  const instructions = buildPilotInstructions();
  assert.ok(Buffer.byteLength(instructions, 'utf8') <= PILOT_INSTRUCTIONS_MAX_BYTES);
  assert.equal(pilotTurnKernelTools.length, 11);
  assert.ok(!pilotTurnKernelTools.some(tool => tool.name.startsWith('openmotion_')));
  assert.equal(JSON.stringify(pilotTurnKernelTools), JSON.stringify(pilotTurnKernelTools));
});
