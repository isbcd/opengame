import { beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { validProperties } from '../../../tracking/core.ts';
import { studioEvents } from '../../../tracking/events.ts';
import { mediaGenerationErrorCodes } from '../../../tracking/tool-field-enums.ts';
import type { GenerationJob, Model } from '../../../shared/gateway';

const sent: { event: string; properties: Record<string, unknown> }[] = [];
vi.mock('./tracking', () => ({ trackMotion: vi.fn(async (event: string, properties: Record<string, unknown>) => { sent.push({ event, properties }); return 'queued'; }) }));
const tracking = await import('./generationTracking');
beforeAll(async () => { await (await import('./reporting')).loadReportingTransport(); });
beforeEach(() => { sent.length = 0; });
const context = { studio: 'design', scene: 'text-to-image', model: 'account:nano-banana-3' };
const expectAdmitted = () => { for (const row of sent) expect(validProperties(studioEvents, row.event, row.properties), `${row.event} ${JSON.stringify(row.properties)}`).toBe(true); };
const model: Model = { id: 'account:nano-banana-3-lite', provider: 'account', modelId: 'nano-banana-3-lite', label: 'Nano Banana 3 Lite', modality: 'image', source: 'live', mode: 'text-to-image' };
const job = (changes: Partial<GenerationJob>): GenerationJob => ({ id: '5a1f0d1e-8a7b-4c2d-9e3f-1a2b3c4d5e6f', modality: 'image', prompt: 'PRIVATE', state: 'failed', model,
  parameters: { aspect_ratio: '9:16', resolution: '4K' }, capabilityId: 'text-to-image', requestHash: 'h', phase: 'failed', assets: [], createdAt: 1_000, updatedAt: 13_500, ...changes });

it('maps every gateway error code to who the failure is on', () => {
  const table = Object.fromEntries(mediaGenerationErrorCodes.map(code => [code, tracking.jobErrorCategory(code)]));
  expect(table).toEqual({
    AUTH_REJECTED: 'internal', PLAN_NOT_ENTITLED: 'quota_insufficient', BALANCE_LOW: 'quota_insufficient', RATE_LIMITED: 'provider_rate_limit', INVALID_REQUEST: 'provider_unsupported_param',
    CONTENT_BLOCKED: 'provider_content_policy', UPSTREAM_5XX: 'provider_other', NETWORK_ERROR: 'network', UPLOAD_FAILED: 'network', EMPTY_OUTPUT: 'provider_other',
    PROVIDER_UNAVAILABLE: 'provider_other', CONFIG_CHANGED: 'internal', NATIVE_RUNTIME_MISSING: 'internal', TIMEOUT: 'provider_timeout', WORKER_INTERRUPTED: 'internal',
    DOWNLOAD_FAILED: 'network', INVALID_MEDIA: 'provider_other', SAVE_FAILED: 'internal', SAVE_UNAVAILABLE: 'internal', REMOTE_FAILED: 'provider_other',
    CANCELLED: 'provider_other', PROVIDER_ERROR: 'provider_other',
  });
  expect(tracking.jobErrorCategory('GENERATION_TIMED_OUT')).toBe('provider_timeout');
  expect(tracking.jobErrorCategory(undefined)).toBe('provider_other');
  expect(tracking.jobErrorCategory('SOMETHING_NEW')).toBe('provider_other');
});

it('reports a finished job once with its duration, parameters and error category, never the prompt', () => {
  tracking.reportGenerationJobResult({ studio: 'design', scene: 'text-to-image' }, job({ errorCode: 'CONTENT_BLOCKED' }));
  tracking.reportGenerationJobResult({ studio: 'design', scene: 'text-to-image' }, job({ state: 'failed', errorCode: 'GENERATION_TIMED_OUT' }));
  tracking.reportGenerationJobResult({ studio: 'design', scene: 'text-to-image' }, job({ state: 'completed', errorCode: undefined }));
  tracking.reportGenerationJobResult({ studio: 'design', scene: 'text-to-image' }, job({ state: 'running' }));
  expect(sent.map(row => row.properties.outcome)).toEqual(['failed', 'failed', 'completed']);
  expect(sent[0].properties).toEqual({ page_name: 'creative_studio', studio_id: 'design', scene_id: 'text-to-image', model_provider: 'account', model_id: 'nano-banana-3-lite',
    modality: 'image', job_id: '5a1f0d1e-8a7b-4c2d-9e3f-1a2b3c4d5e6f', outcome: 'failed', duration_ms: 12_500, capability_id: 'text-to-image', aspect: '9:16', resolution: '4k',
    error_category: 'provider_content_policy', error_code: 'CONTENT_BLOCKED' });
  expect(sent[1].properties).toMatchObject({ error_category: 'provider_timeout', error_code: 'TIMEOUT' });
  expect(sent[2].properties.error_category).toBeUndefined();
  expectAdmitted();
  expect(JSON.stringify(sent)).not.toMatch(/PRIVATE|Nano Banana/);
});

it('classifies submit refusals from the gate and HTTP status only', () => {
  expect(tracking.submitFailureReason(new Error('x'), 'plan')).toBe('plan_gate');
  expect(tracking.submitFailureReason(new Error('x'), 'balance')).toBe('balance_gate');
  expect(tracking.submitFailureReason(new Error('x'), 'concurrency')).toBe('concurrency_gate');
  expect(tracking.submitFailureReason(Object.assign(new Error('x'), { status: 401 }))).toBe('signed_out');
  expect(tracking.submitFailureReason(Object.assign(new Error('x'), { status: 429 }))).toBe('rate_limited');
  expect(tracking.submitFailureReason(Object.assign(new Error('x'), { status: 422 }))).toBe('invalid_request');
  expect(tracking.submitFailureReason(Object.assign(new Error('x'), { status: 503 }))).toBe('server_error');
  expect(tracking.submitFailureReason(new TypeError('Failed to fetch'))).toBe('network');
  expect(tracking.submitFailureReason('odd')).toBe('other');
});

it('reports composer and gallery clicks with closed values only', () => {
  tracking.reportCapabilitySwitch(context, 'text-to-image', 'image-edit');
  tracking.reportModelPickerOpen(context);
  tracking.reportComposerToggle(context, false);
  tracking.reportModelSelect(context, 'account:nano-banana-3', 'account:nano-banana-3-lite');
  tracking.reportAspectSelect(context, '16:9');
  tracking.reportAspectSelect(context, '7:3');
  tracking.reportResolutionSelect(context, '4K', true);
  tracking.reportGenerateClick(context, { capability: 'text-to-image', parameters: { output: { aspect_ratio: '1:1', resolution: '1k' } }, referenceCount: 2, prompt: 'x'.repeat(600), batchCount: 4, modality: 'image' });
  tracking.reportGalleryClick(context, 'filter_select', tracking.galleryModelFilterFields('account:nano-banana-3-lite'));
  tracking.reportGalleryClick(context, 'search_submit', { has_query: true, result_count: 3 });
  const clicks = sent.map(row => row.properties);
  expect(clicks[0]).toMatchObject({ area: 'asset_create', element: 'capability_switch', from_capability_id: 'text-to-image', capability_id: 'image-edit' });
  expect(clicks[2]).toMatchObject({ element: 'composer_toggle', expanded: false });
  expect(clicks[3]).toMatchObject({ element: 'model_select', from_model_id: 'nano-banana-3', model_id: 'nano-banana-3-lite' });
  expect(clicks[5]).toMatchObject({ element: 'aspect_select', aspect: 'other' });
  expect(clicks[6]).toMatchObject({ element: 'resolution_select', resolution: '4k', blocked: true });
  expect(clicks[7]).toMatchObject({ element: 'generate_click', aspect: '1:1', resolution: '1k', reference_count: 2, prompt_length_bucket: '501+', batch_count: 4 });
  expect(clicks[8]).toMatchObject({ area: 'asset_gallery', filter_type: 'model', filter_model_id: 'nano-banana-3-lite' });
  expect(clicks[9]).toMatchObject({ element: 'search_submit', has_query: true, result_count: 3 });
  expect(tracking.promptLengthBucket('  ')).toBe('0');
  expectAdmitted();
});

it('fills untouched aspect and resolution controls from the model defaults', () => {
  const model = { defaults: { aspect_ratio: '1:1' }, generationOptions: { fields: [{ key: 'resolution', label: 'Resolution', kind: 'choice', default: '2K' }] } } as unknown as Model;
  expect(tracking.parameterFields(tracking.withShapeDefaults(model, {}))).toEqual({ aspect: '1:1', resolution: '2k' });
  expect(tracking.parameterFields(tracking.withShapeDefaults(model, { aspect_ratio: '16:9' }))).toEqual({ aspect: '16:9', resolution: '2k' });
  expect(tracking.withShapeDefaults(undefined, { size: '4K' })).toEqual({ size: '4K' });
  // With a reference attached the edit option set decides the default, ahead of the model's base defaults.
  const edit = { fields: [{ key: 'resolution', label: 'Resolution', kind: 'choice', default: '4K' }] } as unknown as Model['generationOptions'];
  expect(tracking.parameterFields(tracking.withShapeDefaults(model, {}, edit))).toEqual({ aspect: '1:1', resolution: '4k' });
  expect(tracking.parameterFields(tracking.withShapeDefaults({ ...model, defaults: { resolution: '1K' } }, {}, edit))).toMatchObject({ resolution: '1k' });
  // A model filter the catalogue no longer lists is not reported as clearing the filter.
  expect(tracking.galleryModelFilterFields(undefined)).toEqual({ filter_type: 'model' });
  expect(tracking.galleryModelFilterFields(null)).toEqual({ filter_type: 'model', filter_value: 'all' });
});

it('joins the composer exposure, clicks and the job result by one entry_id', () => {
  const entryId = '0bc7e589-64df-4d32-8775-75908ade84d4';
  const image = { studio: 'design', scene: 'text-to-image', model: 'account:nano-banana-3', entryId, modality: 'image' };
  tracking.reportComposerView(image, { capability: 'text-to-image', modality: 'image' });
  tracking.reportModelPickerOpen(image);
  tracking.reportAspectSelect(image, '16:9');
  tracking.reportResolutionSelect(image, '4K', true);
  tracking.reportGenerateClick(image, { capability: 'text-to-image', parameters: { aspect_ratio: '16:9', resolution: '2K' }, referenceCount: 1, prompt: 'PRIVATE', modality: 'image', method: 'keyboard' });
  tracking.reportGenerationJobResult({ studio: 'design', scene: 'text-to-image', entryId }, job({ errorCode: 'INVALID_REQUEST' }));
  expect(sent.map(row => [row.event, row.properties.area, row.properties.element])).toEqual([
    ['surface_view', 'asset_create', 'composer'], ['ui_click', 'model_picker', 'model_picker_open'], ['ui_click', 'generation_params', 'aspect_select'],
    ['ui_click', 'generation_params', 'resolution_select'], ['ui_click', 'asset_create', 'generate_click'], ['asset_generation_job_result', undefined, undefined],
  ]);
  expect(sent.every(row => row.properties.entry_id === entryId && row.properties.modality === 'image')).toBe(true);
  expect(sent[3].properties).toMatchObject({ resolution: '4k', blocked: true });
  expect(sent[4].properties).toMatchObject({ aspect: '16:9', resolution: '2k', interaction_method: 'keyboard' });
  expect(sent[5].properties).toMatchObject({ error_category: 'provider_unsupported_param', error_code: 'INVALID_REQUEST' });
  expect(JSON.stringify(sent)).not.toContain('PRIVATE');
  tracking.reportComposerView({ ...image, entryId: 'not-a-uuid' }, {});
  expect(sent.at(-1)?.properties).not.toHaveProperty('entry_id');
  expectAdmitted();
});

it('reports the image page guidance by capability and example position, never the example text', async () => {
  const entryId = '8b6f2f0e-5d1c-4f0a-9c2b-3d4e5f6a7b8c';
  const view = { ...context, entryId, modality: 'image' };
  tracking.reportCapabilityGuideView(view, 'image-edit');
  tracking.reportGuidanceClick(view, 'guide_fill_example', { capability: 'image-edit' });
  tracking.reportGuidanceClick(view, 'try_prompt', { position: 2 });
  tracking.reportGuidanceClick(view, 'idea_select', { position: 3 });
  tracking.reportGuidanceClick(view, 'use_example', { position: 0 });
  expect(sent.map(row => [row.event, row.properties.element, row.properties.capability_id, row.properties.position])).toEqual([
    ['surface_view', 'guide', 'image-edit', undefined],
    ['ui_click', 'guide_fill_example', 'image-edit', undefined],
    ['ui_click', 'try_prompt', 'text-to-image', 2],
    ['ui_click', 'idea_select', 'text-to-image', 3],
    ['ui_click', 'use_example', 'text-to-image', undefined],
  ]);
  for (const row of sent) expect(row.properties).toMatchObject({ area: 'asset_create', entry_id: entryId, scene_id: 'text-to-image' });
  expectAdmitted();
  const { imageCapabilityGuides, imageTryExamples } = await import('./imageGuides');
  expect(Object.keys(imageCapabilityGuides)).toEqual(['text-to-image', 'image-edit', 'remove-background', 'image-blend', 'relight']);
  expect(imageTryExamples('text-to-image')).toHaveLength(3);
  expect(imageTryExamples('image-blend')).toHaveLength(3);
  expect(imageTryExamples('text-to-video')).toEqual([]);
});
