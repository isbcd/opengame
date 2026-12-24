import assert from 'node:assert/strict';
import test from 'node:test';
import { preparePilotAttachments } from '../../gateway/cloud/pilot/attachments.ts';
import { buildPilotInput } from '../../gateway/cloud/pilot/input.ts';
import {
  buildPilotWorkflowContext,
  buildPilotWorkflowTemplateContext,
  WORKFLOW_CONTEXT_MAX_BYTES,
  WORKFLOW_CONTEXT_TAG,
} from '../../gateway/cloud/pilot/workflow-context.ts';
import { validateWorkflowAttachments } from '../../gateway/cloud/scenario-runs.ts';
import { ScenarioRuns } from '../../gateway/scenario-runs.ts';
import { findScenario } from '../../shared/scenarios.ts';
import type { ScenarioRecordStore } from '../../src/contracts/scenario-store.ts';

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

test('Hero Visual workflowChannel enforces single-poster scope in bound, compact, and template-only Pilot inputs while keeping all-channel intact', async () => {
  const scenario = findScenario('black-friday')!;
  const records = memoryScenarioStore();
  const runs = new ScenarioRuns('/tmp/pilot-workflow-quick-hero', undefined, undefined, records);
  const { run: boundHeroRun } = await runs.create({
    scenarioId: 'black-friday',
    requestId: 'create-quick-hero',
    locale: 'en',
    brief: {
      idea: 'Minimalist ceramic pour-over kettle for morning coffee ritual',
      aspect: '3:4',
    },
  });
  boundHeroRun.steps['detail-page'].status = 'skipped';
  boundHeroRun.steps['sales-film'].status = 'skipped';
  boundHeroRun.steps.social.status = 'skipped';

  const heroSources = {
    upload: async () => null,
    screenshot: async () => null,
    hasGame: async () => false,
    designStudioEnabled: true,
    workflowRun: async () => ({ scenario, run: boundHeroRun, designStudioEnabled: true, locale: 'en' }),
    copyToGame: async () => {},
  };

  // 1. Bound Hero Visual run -> single poster only (no selling-point poster, lifestyle image, or video).
  const boundPrepared = await preparePilotAttachments(
    [{ kind: 'workflow', id: 'black-friday', runId: boundHeroRun.id, workflowChannel: 'quick-hero', title: 'E-commerce Promo Kit' }],
    heroSources,
    { contextTags: [{ kind: 'mode', label: 'Marketing Studio · Hero Visual', source: 'explicit' }] },
  );
  assert.ok(boundPrepared);
  const boundHanded = await boundPrepared.handOver({ showImages: false });
  const boundInput = buildPilotInput({ text: 'Create a hero visual for my kettle', attachments: boundHanded.text });
  assert.ok(Buffer.byteLength(boundHanded.text, 'utf8') <= WORKFLOW_CONTEXT_MAX_BYTES);
  assert.match(boundInput, /"channelPack":\s*"quick-hero"/);
  assert.match(boundInput, /"format":\s*"aigc-hero-poster"/);
  assert.match(boundInput, /generate ONLY 1 publication-ready raster PNG\/JPG hero visual poster \(3:4\)/i);
  assert.doesNotMatch(boundInput, /selling-point callout poster|lifestyle visual|Promo video: standalone AIGC MP4/i);

  // 2. Bound Hero Visual compact output (oversized brief + pool assets forcing Stage 3 compaction) still enforces 1 image.
  const heavyHeroRun = structuredClone(boundHeroRun);
  heavyHeroRun.brief = {
    ...heavyHeroRun.brief,
    pageUrl: `https://shop.example.com/products/${'kettle-pro-'.repeat(24)}`,
    productName: 'A'.repeat(260),
    brandName: 'B'.repeat(260),
    productDescription: 'C'.repeat(4000),
    audience: 'D'.repeat(2000),
    visualStyle: 'E'.repeat(1200),
    offerDetails: 'F'.repeat(1200),
    sellingPoints: Array.from({ length: 12 }, (_, idx) => `Point ${idx}: ${'G'.repeat(180)}`),
    notes: Array.from({ length: 12 }, (_, idx) => `Note ${idx}: ${'H'.repeat(180)}`),
  };
  const heavyPoolPaths = new Map<string, string>();
  heavyHeroRun.pool = Array.from({ length: 8 }, (_, idx) => {
    const assetId = `11111111-1111-4111-8111-11111111110${idx}`;
    const versionId = `22222222-2222-4222-8222-22222222220${idx}`;
    heavyPoolPaths.set(`${assetId}:${versionId}`, `/workspace/projects/attachments/library/${assetId}-${versionId}-product-reference-photo-${idx}.png`);
    return {
      id: `pool-${idx}`,
      kind: 'image' as const,
      label: `Product Reference Angle ${idx} ${'X'.repeat(60)}`,
      ref: { type: 'asset' as const, assetId, versionId },
      source: 'upload' as const,
      stepId: 'upload',
      pinned: false,
      tags: ['product'],
      addedAt: 1000 + idx,
    };
  });
  const compactHeroCtx = buildPilotWorkflowContext({
    scenario,
    run: heavyHeroRun,
    designStudioEnabled: true,
    locale: 'en',
    workflowChannel: 'quick-hero',
    poolAssetPaths: heavyPoolPaths,
  });
  assert.ok(Buffer.byteLength(compactHeroCtx, 'utf8') <= WORKFLOW_CONTEXT_MAX_BYTES);
  assert.match(compactHeroCtx, /"channelPack":"quick-hero"/);
  assert.match(compactHeroCtx, /Deliver ONLY 1 standalone raster PNG\/JPG hero visual poster/i);
  assert.doesNotMatch(compactHeroCtx, /promo posters\/visuals|selling-point callout poster|AIGC MP4/i);

  // 3. Template-only fallback (no runId) with Hero Visual -> 1 hero poster only, never requests video or full kit.
  const templatePrepared = await preparePilotAttachments(
    [{ kind: 'workflow', id: 'black-friday', workflowChannel: 'quick-hero', title: 'E-commerce Promo Kit' }],
    heroSources,
    { contextTags: [{ kind: 'mode', label: 'Marketing Studio · Hero Visual', source: 'explicit' }] },
  );
  assert.ok(templatePrepared);
  const templateHanded = await templatePrepared.handOver({ showImages: false });
  const templateInput = buildPilotInput({ text: 'Create a hero visual for my kettle', attachments: templateHanded.text });
  assert.ok(Buffer.byteLength(templateHanded.text, 'utf8') <= WORKFLOW_CONTEXT_MAX_BYTES);
  const templateMatch = templateHanded.text.match(new RegExp(`<${WORKFLOW_CONTEXT_TAG}>\\n([\\s\\S]*?)\\n</${WORKFLOW_CONTEXT_TAG}>`));
  assert.ok(templateMatch);
  const templatePayload = JSON.parse(templateMatch[1]) as {
    channelPack?: string;
    deliverables: Array<{ id: string; type: string; format?: string }>;
    skipped?: string[];
  };
  assert.equal(templatePayload.channelPack, 'quick-hero');
  assert.deepEqual(templatePayload.deliverables, [
    { id: 'product-images', title: 'Single hero visual poster (1 image)', type: 'image', format: 'aigc-hero-poster' },
  ]);
  assert.deepEqual(templatePayload.skipped, ['detail-page', 'sales-film', 'social']);
  assert.match(templateInput, /generate ONLY 1 publication-ready raster PNG\/JPG hero visual poster/i);
  assert.doesNotMatch(templateInput, /Promo video: standalone AIGC MP4|pdp-banner\.png|selling-point callout poster/i);

  // 4. Explicit all-channel request (bound and template-only) keeps full multi-asset kit including video intact.
  const { run: fullKitRun } = await runs.create({
    scenarioId: 'black-friday',
    requestId: 'create-all-channel',
    locale: 'en',
    brief: { idea: 'All-channel launch for ceramic kettle', aspect: '9:16' },
  });
  const fullPrepared = await preparePilotAttachments(
    [{ kind: 'workflow', id: 'black-friday', runId: fullKitRun.id, workflowChannel: 'all-channel', title: 'E-commerce Promo Kit' }],
    { ...heroSources, workflowRun: async () => ({ scenario, run: fullKitRun, designStudioEnabled: true, locale: 'en' }) },
    { contextTags: [{ kind: 'mode', label: 'Marketing Studio · All-channel kit', source: 'explicit' }] },
  );
  assert.ok(fullPrepared);
  const fullHanded = await fullPrepared.handOver({ showImages: false });
  const fullInput = buildPilotInput({ text: 'Build full campaign kit', attachments: fullHanded.text });
  assert.match(fullInput, /"channelPack":\s*"all-channel"/);
  assert.match(fullInput, /cohesive raster PNG\/JPG set \(9:16\).*pdp-banner\.png/);
  assert.match(fullInput, /Promo video: standalone AIGC MP4 clip\(s\) \(9:16\)/);

  const fullTemplateCtx = buildPilotWorkflowTemplateContext({
    scenario,
    designStudioEnabled: true,
    workflowChannel: 'all-channel',
  });
  assert.match(fullTemplateCtx, /"format":\s*"aigc-image-set"/);
  assert.match(fullTemplateCtx, /"format":\s*"aigc-video"/);

  // 5. Invalid workflowChannel values are rejected by both turn validation and Pilot attachment resolution.
  assert.throws(
    () => validateWorkflowAttachments([{ kind: 'workflow', id: 'black-friday', title: 'Kit', workflowChannel: 'invalid-pack' as never }]),
    /Invalid workflow channel association/,
  );
  await assert.rejects(
    () => preparePilotAttachments(
      [{ kind: 'workflow', id: 'black-friday', title: 'Kit', workflowChannel: 'invalid-pack' as never }],
      heroSources,
    ),
  );
});
