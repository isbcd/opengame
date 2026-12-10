import assert from 'node:assert/strict';
import http from 'node:http';
import { describe, it } from 'node:test';
import {
  AMR_PUBLIC_CATALOG_SNAPSHOT,
  assertValidModelParameters,
  clearPublicCatalogCache,
  compactImageProfileConstraints,
  compactModelParameterSummary,
  compatibleImageResolutions,
  describeKnownModel,
  fetchPublicMediaCatalog,
  getAmrPublicCatalogSnapshot,
  getModelFields,
  invalidatePublicCatalogCache,
  listKnownModels,
  normalizeCatalog,
  normalizeMediaModel,
  prepareModelParameters,
  PUBLIC_CATALOG_CACHE_MAX_ENTRIES,
  validateModelParameters,
  type PublicCatalogCacheEntry,
} from '../src/capabilities/index.ts';
import { createMediaClient, isMediaSdkError } from '../src/index.ts';
import { createMediaRegistry, defaultAmrRegistry, parseMediaRegistryPatch } from '../src/registry/index.ts';

const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000000020001e221bc330000000049454e44ae426082',
  'hex',
);

async function startServer(handler: http.RequestListener): Promise<{ server: http.Server; baseUrl: string }> {
  const server = http.createServer(handler);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('Unexpected listen address');
  return { server, baseUrl: `http://127.0.0.1:${addr.port}` };
}

describe('@opendesignai/media-sdk/capabilities — full 5-modality schema engine', () => {
  it('normalizes all 24 synced AMR models across image, video, audio, 3d, and world', () => {
    const models = listKnownModels();
    assert.ok(models.length >= 24, `expected >= 24 known models, got ${models.length}`);
    const modalities = new Set(models.map(m => m.modality));
    assert.deepEqual([...modalities].sort(), ['3d', 'audio', 'image', 'video', 'world']);
    assert.ok(AMR_PUBLIC_CATALOG_SNAPSHOT.catalogVersion.length > 8);

    for (const m of models) {
      assert.ok(m.model.length > 0);
      assert.ok(m.displayName.length > 0);
      assert.ok(m.endpoints.length >= 2, `${m.model} missing endpoints`);
      assert.ok(m.fields.length > 0, `${m.model} missing normalized fields`);
      assert.ok(m.pricing?.display, `${m.model} missing pricing display`);
    }
  });

  it('handles image profiles, generate vs edit operation-scoped parameters, and cross-field rules', () => {
    const flare = describeKnownModel('gpt-image-2.6-flare')!;
    assert.ok(flare?.image);
    assert.equal(flare.inputs.acceptsImages, true);
    assert.equal(flare.inputs.maxImages, 16);
    assert.equal(flare.inputs.supportsMask, true);
    assert.equal(flare.inputs.supportsMarkup, true);

    assert.deepEqual(compatibleImageResolutions(flare, '16:9', 'generate'), ['2K', '4K']);
    assert.deepEqual(compatibleImageResolutions(flare, '4:5', 'generate'), ['1K']);
    // 4:5 is only available on generations (15 profiles), not edits (14 profiles)
    assert.deepEqual(compatibleImageResolutions(flare, '4:5', 'edit'), []);

    const constraints = compactImageProfileConstraints(flare, 'generate');
    assert.ok(constraints && constraints.groups.length >= 3);

    const genKeys = getModelFields(flare, { mode: 'generate' }).map(f => f.key);
    const editKeys = getModelFields(flare, { mode: 'edit' }).map(f => f.key);
    const editNoAssetKeys = getModelFields(flare, { mode: 'edit', includeAssetFields: false }).map(f => f.key);
    assert.ok(!genKeys.includes('mask_asset_id'));
    assert.ok(!genKeys.includes('markup_asset_id'));
    assert.ok(editKeys.includes('mask_asset_id'));
    assert.ok(editKeys.includes('markup_asset_id'));
    assert.ok(!editNoAssetKeys.includes('mask_asset_id'));

    // Cross-field format constraints
    const badGif = validateModelParameters(flare, { frame_count: 8, output_format: 'png' });
    assert.equal(badGif.ok, false);
    assert.ok(badGif.issues.some(i => i.key === 'frame_count' && i.code === 'invalid_combination'));

    const goodGif = validateModelParameters(flare, { frame_count: 8, output_format: 'gif' });
    assert.equal(goodGif.ok, true);

    const badTransparentJpeg = validateModelParameters(flare, {
      background: 'transparent',
      output_format: 'jpeg',
    });
    assert.equal(badTransparentJpeg.ok, false);
    assert.ok(badTransparentJpeg.issues.some(i => i.key === 'background' && i.code === 'invalid_combination'));

    // nano-banana-3: edit-only `task` parameter & 15 MiB limit
    const nb3 = describeKnownModel('nano-banana-3')!;
    assert.equal(nb3.limits.max_file_bytes, 15_728_640);
    assert.ok(!getModelFields(nb3, { mode: 'generate' }).some(f => f.key === 'task'));
    assert.ok(getModelFields(nb3, { mode: 'edit' }).some(f => f.key === 'task'));

    // nano-banana-3-lite: text-to-image only (maxImages === 0)
    const nb3Lite = describeKnownModel('nano-banana-3-lite')!;
    assert.equal(nb3Lite.inputs.acceptsImages, false);
    assert.equal(nb3Lite.inputs.maxImages, 0);
    const badEdit = validateModelParameters(nb3Lite, {}, { mode: 'edit' });
    assert.equal(badEdit.ok, false);
    assert.ok(badEdit.issues.some(i => i.key === 'images'));

    // Compact summary includes editDiff when edit fields differ
    const summary = compactModelParameterSummary(flare, { includeEditDiff: true });
    assert.ok(summary?.resolutionGroups?.length);
    assert.ok(summary?.editFields?.some(f => f.key === 'mask_asset_id'));

    // Profile pair auto-completion & wire output packing
    const seedream = describeKnownModel('seedream-5.5')!;
    const prep = prepareModelParameters(
      seedream,
      { aspect_ratio: '16:9', background: 'transparent' },
      { packImageOutput: true },
    );
    assert.deepEqual(prep.output, { aspect_ratio: '16:9', resolution: '1K' });
    assert.deepEqual(prep.parameters.output, { aspect_ratio: '16:9', resolution: '1K' });
    assert.equal(prep.parameters.aspect_ratio, undefined);
  });

  it('scrubs dirty -1 video durations, enforces audio always-on, and handles first-frame adaptive ratio', () => {
    const happywan = describeKnownModel('happywan')!;
    assert.ok(happywan.video);
    assert.equal(happywan.video.durations?.min, 2);
    assert.equal(happywan.video.durations?.max, 30);
    assert.equal(happywan.video.durations?.default, 5);
    assert.equal(happywan.video.durations?.contiguous, true);
    assert.ok(!happywan.video.durations?.values.includes(-1));
    assert.equal(happywan.video.supportsAutoDuration, false);
    assert.equal(happywan.video.audioMode, 'none');
    assert.equal(happywan.video.supportsWatermark, true);
    assert.equal(happywan.inputs.maxImages, 5);
    assert.equal(happywan.inputs.maxVideos, 1);
    assert.equal(happywan.inputs.maxAudios, 1);
    assert.ok(!getModelFields(happywan).some(f => f.key === 'generate_audio'));
    assert.equal(validateModelParameters(happywan, { duration: -1 }).ok, false);

    // Server explicitly opting into supports_auto_duration allows duration=-1
    const happywanAuto = normalizeMediaModel({
      model: 'happywan',
      kind: 'video',
      capabilities: {
        durations: [5, -1, 2, 3, 4, 6],
        supports_auto_duration: true,
      },
    });
    assert.equal(happywanAuto.video?.supportsAutoDuration, true);
    assert.equal(validateModelParameters(happywanAuto, { duration: -1 }).ok, true);

    // wan-2.7 & magi-2: always-on native audio rejects generate_audio=false
    for (const id of ['wan-2.7', 'magi-2']) {
      const m = describeKnownModel(id)!;
      assert.equal(m.video?.audioMode, 'always_on', id);
      assert.equal(m.video?.defaultAudioEnabled, true, id);
      assert.ok(!getModelFields(m).some(f => f.key === 'generate_audio'), id);
      const res = validateModelParameters(m, { generate_audio: false });
      assert.equal(res.ok, false, id);
    }

    // wan-2.7 first-frame ratio rule
    const wan = describeKnownModel('wan-2.7')!;
    assert.equal(wan.video?.firstFrameFollowsInputRatio, true);
    const scrubbed = prepareModelParameters(wan, {}, { hasInputImage: true, defaults: { ratio: '16:9' } });
    assert.equal(scrubbed.parameters.ratio, undefined);
    assert.ok(scrubbed.warnings.length > 0);
    assert.equal(validateModelParameters(wan, { ratio: '16:9' }, { hasInputImage: true }).ok, false);
    assert.equal(validateModelParameters(wan, { ratio: 'adaptive' }, { hasInputImage: true }).ok, true);

    // Seedance toggleable audio defaults to true
    const seedance = describeKnownModel('doubao-seedance-2-5-260628')!;
    assert.equal(seedance.video?.audioMode, 'optional');
    assert.equal(seedance.video?.defaultAudioEnabled, true);
    const audioField = getModelFields(seedance).find(f => f.key === 'generate_audio');
    assert.equal(audioField?.default, true);
  });

  it('normalizes speech, music, and SFX schemas including nested audio_params & voice_settings', () => {
    const byteplus = describeKnownModel('byteplus-tts-2')!;
    assert.equal(byteplus.audio?.audioKind, 'speech');
    assert.equal(byteplus.audio?.voices?.length, 10);
    assert.equal(byteplus.audio?.voices?.[0]?.label, 'Vivi · Chinese female');
    const audioParamsField = getModelFields(byteplus).find(f => f.key === 'audio_params');
    assert.ok(audioParamsField?.nestedFields?.some(f => f.key === 'sample_rate'));
    assert.ok(audioParamsField?.nestedFields?.some(f => f.key === 'speech_rate' && f.min === -50 && f.max === 100));
    assert.equal(validateModelParameters(byteplus, { voice: 'custom_voice_id_123' }).ok, true);

    const elevenTts = describeKnownModel('elevenlabs-v3')!;
    assert.ok((elevenTts.audio?.voices?.length ?? 0) >= 6);
    assert.ok(elevenTts.audio?.voices?.some(v => Boolean(v.previewUrl)));
    const voiceSettingsField = getModelFields(elevenTts).find(f => f.key === 'voice_settings');
    assert.ok(voiceSettingsField?.nestedFields?.some(f => f.key === 'stability' && f.min === 0 && f.max === 1));
    assert.ok(voiceSettingsField?.nestedFields?.some(f => f.key === 'speed' && f.min === 0.7 && f.max === 1.2));

    const music = describeKnownModel('elevenlabs-music-v2')!;
    assert.equal(music.audio?.audioKind, 'music');
    assert.deepEqual(music.audio?.durationBounds, { minSeconds: 3, maxSeconds: 300, unit: 'ms', step: 1 });
    const converted = prepareModelParameters(music, { duration: 15 }, { convertMusicDurationToMs: true });
    assert.equal(converted.parameters.music_length_ms, 15_000);
    assert.equal(converted.parameters.duration, undefined);
    assert.equal(validateModelParameters(music, { duration: 15, music_length_ms: 15_000 }).ok, false);
    assert.equal(validateModelParameters(music, { voice: 'x' }).ok, false);

    const sfx = describeKnownModel('elevenlabs-sound-v3')!;
    assert.equal(sfx.audio?.audioKind, 'sfx');
    assert.equal(sfx.limits.max_prompt_length, 450);
    assert.equal(validateModelParameters(sfx, { duration_seconds: 2.5, loop: true }, { prompt: 'x'.repeat(451) }).ok, false);
    assert.equal(validateModelParameters(sfx, { duration_seconds: 2.5, loop: true }, { prompt: 'thunderclap' }).ok, true);
    assert.equal(validateModelParameters(sfx, { duration: 5 }).ok, false);
  });

  it('normalizes 3D & World per-operation schemas, optional GLB filtering, and browser face-count caps', () => {
    const tripo = describeKnownModel('tripo-3.0')!;
    assert.equal(tripo.displayName, 'Tripo 3D v3 (GLB + PBR + optional rig/retarget)');
    assert.equal(tripo.spatial?.operations.length, 14);
    assert.equal(tripo.spatial?.meshFaceParam?.key, 'face_limit');

    const atlas = describeKnownModel('worldlabs-atlas')!;
    assert.equal(atlas.displayName, 'World Labs Atlas v2 (Scene frames, RGB-D, Splats & Mesh)');
    assert.equal(atlas.spatial?.operations.length, 6);
    assert.ok(getModelFields(atlas).some(f => f.key === 'returnDepth'));

    const hy = describeKnownModel('hy-3d-3.6')!;
    assert.equal(hy.spatial?.operations.length, 10);
    assert.equal(hy.fields.length, 27);

    // Cloud callers get full AMR format choices; Three.js callers opt into GLB-only filtering
    const cloudFormatField = getModelFields(hy, { operation: 'text_to_model' }).find(f => f.key === 'result_format');
    assert.deepEqual(cloudFormatField?.choices?.map(c => c.value), ['STL', 'USDZ', 'FBX', 'OBJ', 'GLB']);
    const glbOnlyField = getModelFields(hy, {
      operation: 'text_to_model',
      allowedSpatialFormats: ['GLB'],
    }).find(f => f.key === 'result_format');
    assert.deepEqual(glbOnlyField?.choices?.map(c => c.value), ['GLB']);

    // Per-operation filtering excludes face_count on retopology
    const retopoKeys = getModelFields(hy, { operation: 'retopology' }).map(f => f.key);
    assert.ok(!retopoKeys.includes('face_count'));
    assert.ok(retopoKeys.includes('face_level'));
    assert.ok(retopoKeys.includes('polygon_type'));
    assert.ok(retopoKeys.includes('original_model_task_id'));

    // Browser face-count cap applies ONLY on base ops, never injected on non-base ops
    const clampedBase = prepareModelParameters(
      hy,
      { face_count: 500_000 },
      { operation: 'text_to_model', maxMeshFaces: 30_000 },
    );
    assert.equal(clampedBase.parameters.face_count, 30_000);
    const retopoPrep = prepareModelParameters(
      hy,
      { original_model_task_id: 'm3d_1', face_level: 'medium' },
      { operation: 'retopology', maxMeshFaces: 30_000 },
    );
    assert.equal(retopoPrep.parameters.face_count, undefined);

    // Validation enforces per-operation rules
    assert.equal(
      validateModelParameters(hy, { face_count: 10_000, original_model_task_id: 'm3d_1' }, { operation: 'retopology' }).ok,
      false,
    );
    assert.equal(validateModelParameters(hy, {}, { operation: 'retopology' }).ok, false);
    assert.equal(validateModelParameters(hy, { original_model_task_id: 'm3d_1' }, { operation: 'retopology' }).ok, true);
    assert.equal(validateModelParameters(hy, { original_model_task_id: 'm3d_1' }, { operation: 'format' }).ok, false);
    assert.equal(
      validateModelParameters(hy, { original_model_task_id: 'm3d_1', format: 'GLB' }, { operation: 'format' }).ok,
      true,
    );
    assert.equal(validateModelParameters(hy, {}, { operation: 'motion', prompt: 'x'.repeat(129) }).ok, false);
    assert.equal(validateModelParameters(hy, {}, { operation: 'motion', prompt: 'walk forward' }).ok, true);

    // Unknown future server parameter passes through cleanly (forward compatibility!)
    assert.equal(
      validateModelParameters(hy, { original_model_task_id: 'm3d_1', future_server_knob: 'ultra' }, { operation: 'retopology' }).ok,
      true,
    );

    // assertValidModelParameters throws structured MediaSdkError
    assert.throws(
      () => assertValidModelParameters(hy, {}, { operation: 'format' }),
      err => isMediaSdkError(err) && err.code === 'invalid_parameters' && (err.issues?.length ?? 0) >= 1,
    );
  });

  it('strictly enforces server-wins & supports live newly launched AMR models without SDK upgrade', () => {
    // Explicit server max_input_images: 0 overrides snapshot cap
    const lockedImage = normalizeMediaModel({
      model: 'gpt-image-2.6-flare',
      kind: 'image',
      capabilities: { edits: false, max_input_images: 0 },
    });
    assert.equal(lockedImage.inputs.maxImages, 0);
    assert.equal(lockedImage.inputs.acceptsImages, false);

    // Explicit server operations: [] overrides registry spatial fallback
    const emptyOps = normalizeMediaModel({
      model: 'tripo-3.0',
      kind: '3d_generations',
      operations: [],
      capabilities: {},
    });
    assert.deepEqual(emptyOps.spatial?.operations, []);

    // Brand-new model only in live public catalog (not in baked snapshot!) works immediately
    const brandNew = normalizeMediaModel(
      { model: 'future-3d-v9', kind: '3d_generations', capabilities: {} },
      {
        publicModel: {
          model: 'future-3d-v9',
          kind: '3d_generations',
          description: 'Brand new 3D generator',
          pricing: { unit: 'per_task', display: '$0.5 / task', tiers: [] },
          input_schema: {
            type: 'object',
            properties: {
              parameters: {
                type: 'object',
                properties: {
                  voxel_detail: { type: 'string', enum: ['draft', 'ultra'], default: 'ultra' },
                  rig_skeleton: { type: 'boolean', default: true },
                },
              },
            },
          },
        },
      },
    );
    const fields = getModelFields(brandNew);
    assert.ok(fields.some(f => f.key === 'voxel_detail' && f.choices?.length === 2));
    assert.ok(fields.some(f => f.key === 'rig_skeleton' && f.default === true));
    assert.equal(brandNew.pricing?.display, '$0.5 / task');

    // Remote registry patch supports meshFaceParam, parameters, and operationRequirements
    const patch = parseMediaRegistryPatch({
      spatialFallbacks: {
        'custom-3d-v1': {
          kind: '3d_generations',
          displayName: 'Custom 3D v1',
          operations: ['text_to_model', 'retopology'],
          meshFaceParam: { key: 'face_count', min: 500, max: 500_000, defaultValue: 50_000 },
          parameters: [{ key: 'face_count', type: 'integer', min: 500, max: 500_000, default: 50_000 }],
          operationRequirements: { retopology: { requiredParams: ['original_model_task_id'] } },
        },
      },
    });
    const customReg = createMediaRegistry({ overrides: patch });
    const customModel = normalizeMediaModel(
      { model: 'custom-3d-v1', kind: '3d_generations', capabilities: {} },
      { registry: customReg },
    );
    assert.equal(customModel.spatial?.operations.length, 2);
    assert.equal(customModel.spatial?.meshFaceParam?.max, 500_000);
    assert.equal(validateModelParameters(customModel, {}, { operation: 'retopology' }).ok, false);
  });

  it('integrates client.models.listNormalized, describe, getPublicCatalog fallback, images.cancel, and mask/markup auto-upload', async () => {
    let publicCalls = 0;
    let uploadCounter = 0;
    let lastEditPayload: Record<string, unknown> | undefined;
    let deletedTaskId: string | undefined;

    const { server, baseUrl } = await startServer((req, res) => {
      const url = new URL(req.url ?? '/', baseUrl);

      if (req.method === 'GET' && url.pathname === '/api/v1/media/models') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            models: [
              { model: 'gpt-image-2.6-flare', kind: 'image', enabled: true, capabilities: { edits: true, max_input_images: 16 } },
              { model: 'tripo-3.0', kind: '3d_generations', enabled: true, capabilities: {} },
            ],
          }),
        );
        return;
      }

      if (req.method === 'GET' && url.pathname === '/api/v1/public/media/catalog') {
        publicCalls++;
        if (publicCalls === 1) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              catalog_version: 'live-test-v1',
              models: [
                {
                  model: 'tripo-3.0',
                  kind: '3d',
                  pricing: { unit: 'per_task', display: '$0.25 / task', tiers: [] },
                  limits: { max_file_bytes: 31_457_280 },
                  input_schema: {
                    type: 'object',
                    properties: {
                      parameters: {
                        type: 'object',
                        properties: { pbr: { type: 'boolean' }, live_only_flag: { type: 'boolean' } },
                      },
                    },
                  },
                },
              ],
            }),
          );
          return;
        }
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'unavailable' }));
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/v1/media/uploads') {
        uploadCounter++;
        const id = `ma_masktest_${uploadCounter}`;
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ asset_id: id, upload_url: `${baseUrl}/blob/${id}` }));
        return;
      }
      if (req.method === 'PUT' && url.pathname.startsWith('/blob/')) {
        res.writeHead(200);
        res.end();
        return;
      }
      if (req.method === 'POST' && url.pathname.endsWith('/commit')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'ready' }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/v1/media/images/edits') {
        const chunks: Buffer[] = [];
        req.on('data', c => chunks.push(c));
        req.on('end', () => {
          lastEditPayload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          res.writeHead(202, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ task_id: 'mit_edit_mask_1', status: 'queued' }));
        });
        return;
      }
      if (req.method === 'DELETE' && url.pathname.startsWith('/api/v1/media/images/tasks/')) {
        deletedTaskId = url.pathname.split('/').pop();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ task_id: deletedTaskId, status: 'cancelled' }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    try {
      clearPublicCatalogCache(baseUrl);
      const client = createMediaClient({ auth: 'sk_test', baseUrl, allowPrivateUrls: true });

      const rich = await client.models.listNormalized({ livePublicCatalog: true });
      assert.equal(rich.length, 2);
      const tripo = rich.find(m => m.model === 'tripo-3.0')!;
      assert.equal(tripo.pricing?.display, '$0.25 / task');
      assert.ok(getModelFields(tripo).some(f => f.key === 'live_only_flag'));

      // Upcoming model fallback via describe({ allowSnapshotFallback: true })
      const hy = await client.models.describe('hy-3d-3.6', { allowSnapshotFallback: true });
      assert.equal(hy?.spatial?.operations.length, 10);

      // Force refresh hits 503 -> gracefully falls back to baked-in snapshot!
      const fallbackPub = await fetchPublicMediaCatalog({
        origin: baseUrl,
        forceRefresh: true,
        fallbackToSnapshot: true,
      });
      assert.equal(fallbackPub.source, 'snapshot');
      assert.ok(fallbackPub.models.length >= 24);

      // images.submitEdit auto-uploads images + mask + markup
      const receipt = await client.images.submitEdit({
        model: 'gpt-image-2.6-flare',
        prompt: 'Replace background cleanly',
        images: [TINY_PNG],
        mask: TINY_PNG,
        markup: TINY_PNG,
      });
      assert.equal(receipt.taskId, 'mit_edit_mask_1');
      assert.deepEqual(lastEditPayload?.images, ['ma_masktest_1']);
      assert.equal(lastEditPayload?.mask_asset_id, 'ma_masktest_2');
      assert.equal(lastEditPayload?.markup_asset_id, 'ma_masktest_3');

      // images.cancel invokes DELETE /images/tasks/:taskId
      const cancelled = await client.images.cancel('mit_edit_mask_1');
      assert.deepEqual(cancelled, { taskId: 'mit_edit_mask_1', status: 'cancelled' });
      assert.equal(deletedTaskId, 'mit_edit_mask_1');
    } finally {
      server.close();
      clearPublicCatalogCache(baseUrl);
    }
  });

  it('honors registry: false across normalize, catalog, describe, list, and getModelFields without falling back to defaultAmrRegistry', () => {
    const emptySnapshot = { catalogVersion: 'empty', syncedAt: '', origin: 'https://test.invalid', models: {} };

    // Video: wan-2.7 with registry: false loses registry-only audioMode & firstFrameFollowsInputRatio
    const wanNoReg = describeKnownModel('wan-2.7', { registry: false })!;
    assert.equal(wanNoReg.sources.registry, false);
    assert.equal(wanNoReg.video?.audioMode, 'none');
    assert.equal(wanNoReg.video?.firstFrameFollowsInputRatio, false);

    // Speech: elevenlabs-v3 with registry: false keeps only raw snapshot voice IDs (no curated labels or previewUrls)
    const elevenNoReg = describeKnownModel('elevenlabs-v3', { registry: false })!;
    assert.equal(elevenNoReg.sources.registry, false);
    assert.ok((elevenNoReg.audio?.voices?.length ?? 0) > 0);
    assert.ok(elevenNoReg.audio?.voices?.every(v => v.label === v.value && v.previewUrl === undefined));
    const elevenBareNoReg = normalizeMediaModel(
      { model: 'elevenlabs-v3', kind: 'audio_speech', capabilities: {} },
      { snapshot: emptySnapshot, registry: false },
    );
    assert.equal(elevenBareNoReg.sources.registry, false);
    assert.equal(elevenBareNoReg.audio?.voices, undefined);

    // Music: elevenlabs-music-v2 with registry: false reads schema minimum (10s) instead of registry override (3s)
    const musicNoReg = describeKnownModel('elevenlabs-music-v2', { registry: false })!;
    assert.equal(musicNoReg.sources.registry, false);
    assert.equal(musicNoReg.audio?.durationBounds?.minSeconds, 10);

    // Spatial: tripo-3.0 minimal row with empty snapshot & registry: false gets zero fallback ops/label
    const tripoNoReg = normalizeMediaModel(
      { model: 'tripo-3.0', kind: '3d_generations', capabilities: {} },
      { snapshot: emptySnapshot, registry: false },
    );
    assert.equal(tripoNoReg.sources.registry, false);
    assert.deepEqual(tripoNoReg.spatial?.operations, []);
    assert.equal(tripoNoReg.displayName, 'tripo-3.0');

    // listKnownModels & normalizeCatalog propagate registry: false cleanly
    const listedNoReg = listKnownModels({ registry: false });
    assert.ok(listedNoReg.length >= 24);
    assert.ok(listedNoReg.every(m => m.sources.registry === false));

    const batchNoReg = normalizeCatalog(
      [
        { model: 'tripo-3.0', kind: '3d_generations', capabilities: {} },
        { model: 'wan-2.7', kind: 'video', capabilities: {} },
      ],
      { snapshot: emptySnapshot, registry: false },
    );
    assert.ok(batchNoReg.every(m => m.sources.registry === false));
    assert.deepEqual(batchNoReg[0].spatial?.operations, []);
    assert.equal(batchNoReg[1].video?.audioMode, 'none');

    // getModelFields respects registry: false (and model.sources.registry === false, even after JSON cloning!)
    const rawFlare = {
      model: 'gpt-image-2.6-flare',
      kind: 'image' as const,
      capabilities: { sizes: ['1K', '2K'] },
    };
    const flareNoReg = normalizeMediaModel(rawFlare, { snapshot: emptySnapshot, registry: false });
    assert.equal(flareNoReg.sources.registry, false);
    assert.equal(flareNoReg.image?.nativeParameters.background, undefined);
    assert.ok(flareNoReg.fields.some(f => f.key === 'size'));
    assert.ok(getModelFields(flareNoReg).some(f => f.key === 'size'));
    // Even if cloned over IPC/JSON, sources.registry === false still prevents defaultAmrRegistry re-enabling
    const clonedFlareNoReg = JSON.parse(JSON.stringify(flareNoReg));
    assert.ok(getModelFields(clonedFlareNoReg).some(f => f.key === 'size'));
    // Explicit registry override on getModelFields is also honored both ways
    assert.ok(!getModelFields(flareNoReg, { registry: defaultAmrRegistry }).some(f => f.key === 'size'));

    const flareWithReg = normalizeMediaModel(rawFlare, { snapshot: emptySnapshot });
    assert.equal(flareWithReg.sources.registry, true);
    assert.ok(flareWithReg.image?.nativeParameters.background);
    assert.ok(!getModelFields(flareWithReg).some(f => f.key === 'size'));
    assert.ok(getModelFields(flareWithReg, { registry: false }).some(f => f.key === 'size'));
  });

  it('recursively validates nested object & array schemas, 3D top-level rules, and image input MIME constraints', () => {
    // 1. Nested object validation: byteplus-tts-2 audio_params
    const byteplus = describeKnownModel('byteplus-tts-2')!;
    assert.equal(validateModelParameters(byteplus, { voice: 'zh_female_vv_uranus_bigtts', audio_params: 'mp3' }).ok, false);
    assert.equal(validateModelParameters(byteplus, { voice: 'zh_female_vv_uranus_bigtts', audio_params: null }).ok, false);
    assert.equal(validateModelParameters(byteplus, { voice: 'zh_female_vv_uranus_bigtts', audio_params: [] }).ok, false);
    const badAudioParams = validateModelParameters(byteplus, {
      voice: 'zh_female_vv_uranus_bigtts',
      audio_params: { format: 'flac', sample_rate: 12345, speech_rate: 150, loudness_rate: 1.5 },
    });
    assert.equal(badAudioParams.ok, false);
    assert.ok(badAudioParams.issues.some(i => i.key === 'audio_params.format' && i.code === 'invalid_choice'));
    assert.ok(badAudioParams.issues.some(i => i.key === 'audio_params.sample_rate' && i.code === 'invalid_choice'));
    assert.ok(badAudioParams.issues.some(i => i.key === 'audio_params.speech_rate' && i.code === 'out_of_range'));
    assert.ok(badAudioParams.issues.some(i => i.key === 'audio_params.loudness_rate' && i.code === 'invalid_type'));
    // Forward-compatible unknown nested sub-keys are preserved cleanly
    assert.equal(
      validateModelParameters(byteplus, {
        voice: 'zh_female_vv_uranus_bigtts',
        audio_params: { format: 'wav', sample_rate: 48000, speech_rate: 10, future_dsp_mode: 'studio' },
      }).ok,
      true,
    );

    // Nested object validation: elevenlabs-v3 voice_settings
    const eleven = describeKnownModel('elevenlabs-v3')!;
    const badVoiceSettings = validateModelParameters(eleven, {
      voice: '21m00Tcm4TlvDq8ikWAM',
      voice_settings: { stability: 1.5, speed: 0.4, use_speaker_boost: 'yes' },
    });
    assert.equal(badVoiceSettings.ok, false);
    assert.ok(badVoiceSettings.issues.some(i => i.key === 'voice_settings.stability' && i.code === 'out_of_range'));
    assert.ok(badVoiceSettings.issues.some(i => i.key === 'voice_settings.speed' && i.code === 'out_of_range'));
    assert.ok(badVoiceSettings.issues.some(i => i.key === 'voice_settings.use_speaker_boost' && i.code === 'invalid_type'));
    assert.equal(
      validateModelParameters(eleven, {
        voice: '21m00Tcm4TlvDq8ikWAM',
        voice_settings: { stability: 0.5, speed: 1.0, use_speaker_boost: true, future_pitch: 0.2 },
      }).ok,
      true,
    );

    // 2. Nested required object & array item schemas: hy-3d-3.6
    const hy = describeKnownModel('hy-3d-3.6')!;
    const missingFileUrl = validateModelParameters(hy, { file: { type: 'glb' }, format: 'FBX' }, { operation: 'format' });
    assert.equal(missingFileUrl.ok, false);
    assert.ok(missingFileUrl.issues.some(i => i.key === 'file.url' && i.code === 'missing_required'));

    const badFileType = validateModelParameters(
      hy,
      { file: { url: 'https://example.com/model.glb', type: 'stl' }, format: 'GLB' },
      { operation: 'format' },
    );
    assert.equal(badFileType.ok, false);
    assert.ok(badFileType.issues.some(i => i.key === 'file.type' && i.code === 'invalid_choice'));

    assert.equal(
      validateModelParameters(
        hy,
        { file: { url: 'https://example.com/model.fbx', type: 'fbx', future_hint: 1 }, format: 'GLB' },
        { operation: 'format' },
      ).ok,
      true,
    );

    // Array validation: view_types & multi_view_images
    assert.equal(
      validateModelParameters(hy, { view_types: 'back' }, { operation: 'multiview_to_model' }).ok,
      false,
    );
    const badViewTypes = validateModelParameters(
      hy,
      { view_types: ['back', 'invalid_angle'] },
      { operation: 'multiview_to_model' },
    );
    assert.equal(badViewTypes.ok, false);
    assert.ok(badViewTypes.issues.some(i => i.key === 'view_types[1]' && i.code === 'invalid_choice'));

    const badMultiview = validateModelParameters(
      hy,
      { multi_view_images: [{ view_type: 'back' }, 'not-an-object'] },
      { operation: 'multiview_to_model' },
    );
    assert.equal(badMultiview.ok, false);
    assert.ok(badMultiview.issues.some(i => i.key === 'multi_view_images[0].view_image_url' && i.code === 'missing_required'));
    assert.ok(badMultiview.issues.some(i => i.key === 'multi_view_images[1]' && i.code === 'invalid_type'));

    assert.equal(
      validateModelParameters(
        hy,
        {
          view_types: ['back', 'left'],
          multi_view_images: [{ view_type: 'back', view_image_url: 'https://example.com/back.png', extra: true }],
        },
        { operation: 'multiview_to_model' },
      ).ok,
      true,
    );

    // Array minItems / maxItems validation on live schema
    const boundedArrModel = normalizeMediaModel(
      { model: 'future-array-3d', kind: '3d_generations', operations: ['text_to_model'], capabilities: {} },
      {
        registry: false,
        publicModel: {
          model: 'future-array-3d',
          kind: '3d_generations',
          input_schema: {
            type: 'object',
            properties: {
              parameters: {
                type: 'object',
                properties: {
                  tags: { type: 'array', minItems: 1, maxItems: 2, items: { type: 'string' } },
                  weights: { type: 'array', items: { type: 'number', minimum: 0, maximum: 1 } },
                },
              },
            },
          },
        },
      },
    );
    assert.equal(validateModelParameters(boundedArrModel, { tags: [] }).ok, false);
    assert.equal(validateModelParameters(boundedArrModel, { tags: ['a', 'b', 'c'] }).ok, false);
    assert.equal(validateModelParameters(boundedArrModel, { tags: ['a', 42] }).ok, false);
    assert.equal(validateModelParameters(boundedArrModel, { tags: ['a', 'b'], weights: [0.5, 1.5] }).ok, false);
    assert.equal(validateModelParameters(boundedArrModel, { tags: ['a', 'b'], weights: [0.25, 0.75] }).ok, true);

    // 3. 3D/World top-level validation (`requiredTopLevel` & `anyOfTopLevelOrParams`)
    assert.equal(validateModelParameters(hy, {}, { operation: 'text_to_model' }).ok, true);
    const missingTextPrompt = validateModelParameters(hy, {}, { operation: 'text_to_model', checkTopLevel: true });
    assert.equal(missingTextPrompt.ok, false);
    assert.ok(missingTextPrompt.issues.some(i => i.key === 'prompt' && i.code === 'missing_required'));
    assert.equal(
      validateModelParameters(hy, {}, { operation: 'text_to_model', topLevel: { prompt: '   ' } }).ok,
      false,
    );
    assert.equal(
      validateModelParameters(hy, {}, { operation: 'text_to_model', topLevel: { prompt: 'bronze dragon statue' } }).ok,
      true,
    );

    assert.equal(validateModelParameters(hy, {}, { operation: 'motion', topLevel: {} }).ok, false);
    assert.equal(
      validateModelParameters(hy, {}, { operation: 'motion', topLevel: { prompt: 'x'.repeat(129) } }).ok,
      false,
    );
    assert.equal(
      validateModelParameters(hy, {}, { operation: 'motion', topLevel: { prompt: 'walk forward' } }).ok,
      true,
    );

    const missingImg = validateModelParameters(hy, {}, { operation: 'image_to_model', topLevel: {} });
    assert.equal(missingImg.ok, false);
    assert.ok(missingImg.issues.some(i => i.key === 'image_asset_ids' && i.code === 'missing_required'));
    assert.equal(
      validateModelParameters(hy, {}, { operation: 'image_to_model', topLevel: { images: [] } }).ok,
      false,
    );
    assert.equal(
      validateModelParameters(hy, {}, { operation: 'image_to_model', topLevel: { image_asset_ids: ['ma_1'] } }).ok,
      true,
    );
    assert.equal(
      validateModelParameters(hy, {}, { operation: 'image_to_model', topLevel: { images: ['ma_1'] } }).ok,
      true,
    );
    assert.equal(
      validateModelParameters(hy, {}, { operation: 'image_to_model', topLevel: { image: 'ma_1' } }).ok,
      true,
    );
    assert.equal(
      validateModelParameters(hy, { image_url: 'https://example.com/ref.png' }, { operation: 'image_to_model', topLevel: {} }).ok,
      true,
    );
    assert.equal(
      validateModelParameters(hy, { image_base64: 'iVBORw0KGgo=' }, { operation: 'image_to_model', checkTopLevel: true }).ok,
      true,
    );

    assert.equal(validateModelParameters(hy, {}, { operation: 'multiview_to_model', checkTopLevel: true }).ok, false);
    assert.equal(
      validateModelParameters(hy, { multi_view_images: [] }, { operation: 'multiview_to_model', checkTopLevel: true }).ok,
      false,
    );
    assert.equal(
      validateModelParameters(
        hy,
        { multi_view_images: [{ view_type: 'back', view_image_url: 'https://example.com/back.png' }] },
        { operation: 'multiview_to_model', checkTopLevel: true },
      ).ok,
      true,
    );

    // 4. Image requiredInputMimeTypesWhen validation (seedream-5.0-pro edit mode)
    const seedreamPro = describeKnownModel('seedream-5.0-pro')!;
    assert.equal(
      validateModelParameters(
        seedreamPro,
        { background: 'transparent', output_format: 'png' },
        { mode: 'edit', inputMimeTypes: ['image/png'] },
      ).ok,
      true,
    );
    assert.equal(
      validateModelParameters(
        seedreamPro,
        { background: 'transparent', output_format: 'png' },
        { mode: 'edit', inputMimeTypes: ['IMAGE/PNG; charset=binary'] },
      ).ok,
      true,
    );
    const badMime = validateModelParameters(
      seedreamPro,
      { background: 'transparent', output_format: 'png' },
      { mode: 'edit', inputMimeTypes: ['image/jpeg'] },
    );
    assert.equal(badMime.ok, false);
    assert.ok(badMime.issues.some(i => i.key === 'background' && i.code === 'invalid_combination'));
    assert.equal(
      validateModelParameters(
        seedreamPro,
        { background: 'transparent', output_format: 'png' },
        { mode: 'edit', inputMimeTypes: ['image/png', 'image/webp'] },
      ).ok,
      false,
    );
    assert.equal(
      validateModelParameters(
        seedreamPro,
        { background: 'transparent', output_format: 'png' },
        { mode: 'edit', inputMimeTypes: [] },
      ).ok,
      false,
    );
    assert.equal(
      validateModelParameters(
        seedreamPro,
        { background: 'opaque', output_format: 'jpeg' },
        { mode: 'edit', inputMimeTypes: ['image/jpeg'] },
      ).ok,
      true,
    );
  });

  it('normalizes unknown brand-new future models (hy-3d-4.0, gpt-image-2.7-pro, future-video-9, future-sfx-4) cleanly with registry: false', () => {
    const emptySnapshot = { catalogVersion: 'empty', syncedAt: '', origin: 'https://test.invalid', models: {} };

    // 1. Future 3D model `hy-3d-4.0` purely from live metadata with registry: false
    const hy4 = normalizeMediaModel(
      {
        model: 'hy-3d-4.0',
        kind: '3d_generations',
        display_name: 'Hunyuan 3D 4.0',
        operations: ['text_to_model', 'image_to_model', 'retopology'],
        capabilities: {
          max_input_images: 12,
          parameters_schema: {
            type: 'object',
            properties: {
              face_count: { type: 'integer', minimum: 2000, maximum: 5_000_000, default: 500_000 },
              face_level: { type: 'string', enum: ['low', 'medium', 'high'], operations: ['retopology'] },
              original_model_task_id: { type: 'string', operations: ['retopology'] },
              result_format: { type: 'string', enum: ['GLB', 'USDZ'], default: 'GLB' },
            },
          },
          operation_schemas: {
            text_to_model: { required: ['prompt'] },
            retopology: { required: ['parameters'], properties: { parameters: { required: ['original_model_task_id'] } } },
          },
        },
      },
      { snapshot: emptySnapshot, registry: false },
    );
    assert.equal(hy4.sources.registry, false);
    assert.equal(hy4.inputs.maxImages, 12);
    assert.equal(hy4.spatial?.meshFaceParam?.key, 'face_count');
    assert.equal(hy4.spatial?.meshFaceParam?.min, 2000);
    assert.equal(hy4.spatial?.meshFaceParam?.max, 5_000_000);
    assert.deepEqual(hy4.spatial?.meshFaceParam?.operations, ['text_to_model', 'image_to_model']);
    assert.ok(!getModelFields(hy4, { operation: 'retopology' }).some(f => f.key === 'face_count'));
    assert.ok(getModelFields(hy4, { operation: 'retopology' }).some(f => f.key === 'face_level'));
    assert.equal(validateModelParameters(hy4, {}, { operation: 'text_to_model', checkTopLevel: true }).ok, false);
    assert.equal(validateModelParameters(hy4, {}, { operation: 'retopology' }).ok, false);
    assert.equal(
      validateModelParameters(hy4, { original_model_task_id: 'm3d_9', face_level: 'high' }, { operation: 'retopology' }).ok,
      true,
    );

    // 2. Future image model `gpt-image-2.7-pro` purely from live public catalog with registry: false
    const gpt27 = normalizeMediaModel(
      { model: 'gpt-image-2.7-pro', kind: 'image', capabilities: {} },
      {
        snapshot: emptySnapshot,
        registry: false,
        publicModel: {
          model: 'gpt-image-2.7-pro',
          name: 'GPT Image 2.7 Pro',
          kind: 'image',
          input_schema: {
            type: 'object',
            properties: {
              prompt: { type: 'string' },
              images: { type: 'array', maxItems: 20 },
              output: {
                oneOf: [
                  { properties: { aspect_ratio: { const: '1:1' }, resolution: { const: '2K' } } },
                  { properties: { aspect_ratio: { const: '16:9' }, resolution: { const: '4K' } } },
                ],
              },
              lighting_preset: { type: 'string', enum: ['studio', 'natural'], default: 'studio' },
              style_strength: { type: 'number', minimum: 0, maximum: 1, default: 0.5 },
              background: {
                type: 'string',
                enum: ['opaque', 'transparent'],
                required_input_mime_types_when: { transparent: ['image/png'] },
              },
            },
          },
        },
      },
    );
    assert.equal(gpt27.sources.registry, false);
    assert.equal(gpt27.inputs.acceptsImages, true);
    assert.equal(gpt27.inputs.maxImages, 20);
    assert.equal(gpt27.image?.hasMultiRatioProfiles, true);
    const gpt27Keys = getModelFields(gpt27, { registry: false }).map(f => f.key);
    assert.ok(gpt27Keys.includes('aspect_ratio'));
    assert.ok(gpt27Keys.includes('lighting_preset'));
    assert.ok(gpt27Keys.includes('style_strength'));
    assert.equal(validateModelParameters(gpt27, { lighting_preset: 'neon' }).ok, false);
    assert.equal(validateModelParameters(gpt27, { lighting_preset: 'studio', style_strength: 0.8 }).ok, true);
    assert.equal(
      validateModelParameters(gpt27, { background: 'transparent' }, { mode: 'edit', inputMimeTypes: ['image/jpeg'] }).ok,
      false,
    );

    // 3. Future video model `future-video-9` purely from live metadata with registry: false
    const vid9 = normalizeMediaModel(
      {
        model: 'future-video-9',
        kind: 'video',
        capabilities: {
          ratios: ['16:9', '9:16', 'adaptive'],
          resolutions: ['1080p', '4k'],
          durations: [4, 8, 12],
          supports_auto_duration: true,
          audio: [true, false],
          first_frame_follows_input_ratio: true,
          max_input_images: 4,
        },
      },
      {
        snapshot: emptySnapshot,
        registry: false,
        publicModel: {
          model: 'future-video-9',
          kind: 'video',
          input_schema: {
            type: 'object',
            properties: {
              camera_motion: { type: 'string', enum: ['pan', 'zoom', 'orbit'], default: 'pan' },
            },
          },
        },
      },
    );
    assert.equal(vid9.sources.registry, false);
    assert.equal(vid9.video?.audioMode, 'optional');
    assert.equal(vid9.video?.firstFrameFollowsInputRatio, true);
    assert.equal(vid9.video?.supportsAutoDuration, true);
    assert.ok(getModelFields(vid9).some(f => f.key === 'camera_motion'));
    assert.equal(validateModelParameters(vid9, { duration: -1, camera_motion: 'orbit' }).ok, true);
    assert.equal(validateModelParameters(vid9, { camera_motion: 'teleport' }).ok, false);
    assert.equal(validateModelParameters(vid9, { ratio: '16:9' }, { hasInputImage: true }).ok, false);

    // 4. Future SFX model reads duration_seconds bounds/default from publicProps instead of hardcoded 0.5..30
    const sfx4 = normalizeMediaModel(
      { model: 'future-sfx-4', kind: 'audio_sound_effects', capabilities: {} },
      {
        snapshot: emptySnapshot,
        registry: false,
        publicModel: {
          model: 'future-sfx-4',
          kind: 'audio_sound_effects',
          input_schema: {
            type: 'object',
            properties: {
              parameters: {
                type: 'object',
                properties: {
                  text: { type: 'string' },
                  duration_seconds: { type: 'number', minimum: 1, maximum: 60, multipleOf: 1, default: 4 },
                },
              },
            },
          },
        },
      },
    );
    assert.equal(sfx4.sources.registry, false);
    assert.deepEqual(sfx4.audio?.durationBounds, { minSeconds: 1, maxSeconds: 60, unit: 'seconds', step: 1 });
    const sfxDurField = getModelFields(sfx4).find(f => f.key === 'duration_seconds');
    assert.equal(sfxDurField?.min, 1);
    assert.equal(sfxDurField?.max, 60);
    assert.equal(sfxDurField?.step, 1);
    assert.equal(sfxDurField?.default, 4);
    assert.equal(validateModelParameters(sfx4, { duration_seconds: 0.5 }).ok, false);
    assert.equal(validateModelParameters(sfx4, { duration_seconds: 45 }).ok, true);
  });

  it('isolates publicCatalogCache for custom fetcher/headers and bounds global LRU cache to 64 origins', async () => {
    clearPublicCatalogCache();
    const origin = 'https://cache-isolation.example.test';
    const makeResponse = (version: string) =>
      new Response(
        JSON.stringify({
          catalog_version: version,
          models: [{ model: 'm-1', kind: 'image' }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );

    try {
      // 1. Custom fetcher bypasses module-global cache (zero cross-test or cross-tenant poisoning)
      let fetchACalls = 0;
      const fetcherA: typeof fetch = async () => {
        fetchACalls++;
        return makeResponse('v-tenant-a');
      };
      let fetchBCalls = 0;
      const fetcherB: typeof fetch = async () => {
        fetchBCalls++;
        return makeResponse('v-tenant-b');
      };

      const resA1 = await fetchPublicMediaCatalog({ origin, fetcher: fetcherA });
      const resA2 = await fetchPublicMediaCatalog({ origin, fetcher: fetcherA });
      const resB = await fetchPublicMediaCatalog({ origin, fetcher: fetcherB });
      assert.equal(resA1.source, 'live');
      assert.equal(resA2.source, 'live');
      assert.equal(fetchACalls, 2);
      assert.equal(resB.catalogVersion, 'v-tenant-b');
      assert.equal(fetchBCalls, 1);

      // 2. Custom headers bypass module-global cache unless cache/cacheKey is explicitly provided
      let headerServerCalls = 0;
      const { server, baseUrl } = await startServer((req, res) => {
        headerServerCalls++;
        const tenant = req.headers['x-tenant'] ?? 'default';
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            catalog_version: `tenant-${String(tenant)}-${headerServerCalls}`,
            models: [{ model: 'm-1', kind: 'image' }],
          }),
        );
      });
      try {
        const t1 = await fetchPublicMediaCatalog({ origin: baseUrl, headers: { 'x-tenant': 'alpha' } });
        const t2 = await fetchPublicMediaCatalog({ origin: baseUrl, headers: { 'x-tenant': 'beta' } });
        assert.equal(t1.source, 'live');
        assert.equal(t2.source, 'live');
        assert.match(t1.catalogVersion, /^tenant-alpha-/);
        assert.match(t2.catalogVersion, /^tenant-beta-/);

        // Explicit cacheKey re-enables tenant-isolated caching
        const k1 = await fetchPublicMediaCatalog({
          origin: baseUrl,
          headers: { 'x-tenant': 'alpha' },
          cacheKey: `${baseUrl}#alpha`,
        });
        const k1Cached = await fetchPublicMediaCatalog({
          origin: baseUrl,
          headers: { 'x-tenant': 'alpha' },
          cacheKey: `${baseUrl}#alpha`,
        });
        const k2 = await fetchPublicMediaCatalog({
          origin: baseUrl,
          headers: { 'x-tenant': 'beta' },
          cacheKey: `${baseUrl}#beta`,
        });
        assert.equal(k1.source, 'live');
        assert.equal(k1Cached.source, 'cache');
        assert.equal(k1Cached.catalogVersion, k1.catalogVersion);
        assert.equal(k2.source, 'live');
        assert.notEqual(k2.catalogVersion, k1.catalogVersion);
      } finally {
        server.close();
      }

      // 3. Explicit caller-owned cache Map works with custom fetcher without touching global cache
      const dedicatedCache = new Map<string, PublicCatalogCacheEntry>();
      let dedicatedCalls = 0;
      const dedicatedFetcher: typeof fetch = async () => {
        dedicatedCalls++;
        return makeResponse(`dedicated-${dedicatedCalls}`);
      };
      const d1 = await fetchPublicMediaCatalog({ origin, fetcher: dedicatedFetcher, cache: dedicatedCache });
      const d2 = await fetchPublicMediaCatalog({ origin, fetcher: dedicatedFetcher, cache: dedicatedCache });
      assert.equal(d1.source, 'live');
      assert.equal(d2.source, 'cache');
      assert.equal(dedicatedCalls, 1);
      assert.equal(dedicatedCache.size, 1);

      // 4. Default global cache enforces bounded LRU max size (64)
      clearPublicCatalogCache();
      assert.equal(PUBLIC_CATALOG_CACHE_MAX_ENTRIES, 64);
      let lruFetchCalls = 0;
      const lruFetcher: typeof fetch = async url => {
        lruFetchCalls++;
        return makeResponse(`lru-${String(url)}-${lruFetchCalls}`);
      };

      for (let i = 1; i <= 64; i++) {
        const loaded = await fetchPublicMediaCatalog({
          origin: `https://origin-${i}.example.test`,
          fetcher: lruFetcher,
          cacheKey: `https://origin-${i}.example.test`,
        });
        assert.equal(loaded.source, 'live');
      }
      assert.equal(lruFetchCalls, 64);

      // Touch origin-1 to make it MRU (so origin-2 becomes LRU)
      const hit1 = await fetchPublicMediaCatalog({
        origin: 'https://origin-1.example.test',
        fetcher: lruFetcher,
        cacheKey: 'https://origin-1.example.test',
      });
      assert.equal(hit1.source, 'cache');
      assert.equal(lruFetchCalls, 64);

      // Insert 65th origin -> evicts LRU (origin-2), while keeping MRU (origin-1)
      const loaded65 = await fetchPublicMediaCatalog({
        origin: 'https://origin-65.example.test',
        fetcher: lruFetcher,
        cacheKey: 'https://origin-65.example.test',
      });
      assert.equal(loaded65.source, 'live');
      assert.equal(lruFetchCalls, 65);

      const stillCached1 = await fetchPublicMediaCatalog({
        origin: 'https://origin-1.example.test',
        fetcher: lruFetcher,
        cacheKey: 'https://origin-1.example.test',
      });
      assert.equal(stillCached1.source, 'cache');

      const evicted2 = await fetchPublicMediaCatalog({
        origin: 'https://origin-2.example.test',
        fetcher: lruFetcher,
        cacheKey: 'https://origin-2.example.test',
      });
      assert.equal(evicted2.source, 'live');
      assert.equal(lruFetchCalls, 66);
    } finally {
      clearPublicCatalogCache();
    }
  });

  it('lazily initializes and deeply freezes AMR_PUBLIC_CATALOG_SNAPSHOT while preserving constant semantics', () => {
    // Facade uses lazy getter descriptors (no eager recursive deepFreeze at module load)
    const modelsDesc = Object.getOwnPropertyDescriptor(AMR_PUBLIC_CATALOG_SNAPSHOT, 'models');
    assert.equal(typeof modelsDesc?.get, 'function');
    assert.equal(Object.isFrozen(AMR_PUBLIC_CATALOG_SNAPSHOT), true);

    // Memoized getter returns the exact deeply frozen snapshot on access
    const snap1 = getAmrPublicCatalogSnapshot();
    const snap2 = getAmrPublicCatalogSnapshot();
    assert.equal(snap1, snap2);
    assert.equal(AMR_PUBLIC_CATALOG_SNAPSHOT.catalogVersion, snap1.catalogVersion);
    assert.equal(AMR_PUBLIC_CATALOG_SNAPSHOT.models, snap1.models);
    assert.equal(Object.isFrozen(snap1), true);
    assert.equal(Object.isFrozen(snap1.models), true);
    assert.equal(Object.isFrozen(snap1.models['hy-3d-3.6']), true);

    // Immutability & serialization semantics remain intact
    assert.throws(() => {
      (AMR_PUBLIC_CATALOG_SNAPSHOT as Record<string, unknown>).catalogVersion = 'mutated';
    }, TypeError);
    assert.throws(() => {
      (AMR_PUBLIC_CATALOG_SNAPSHOT.models as Record<string, unknown>)['hacked'] = {};
    }, TypeError);
    assert.deepEqual(Object.keys(AMR_PUBLIC_CATALOG_SNAPSHOT).sort(), ['catalogVersion', 'models', 'origin', 'syncedAt']);
    const roundTrip = JSON.parse(JSON.stringify(AMR_PUBLIC_CATALOG_SNAPSHOT)) as { catalogVersion: string; models: Record<string, unknown> };
    assert.equal(roundTrip.catalogVersion, snap1.catalogVersion);
    assert.ok(Object.keys(roundTrip.models).length >= 24);
  });

  it('serves stale last-good live catalog on SWR revalidation failure and falls back to snapshot only when cold or invalidated', async () => {
    clearPublicCatalogCache();
    const realDateNow = Date.now;
    let fakeNow = 1_700_000_000_000;
    Date.now = () => fakeNow;

    let modeA: 'live-v1' | 'http-503' | 'network-error' | 'live-v2' = 'live-v1';
    let callsA = 0;
    let callsB = 0;

    const serverA = await startServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (req.method === 'GET' && url.pathname === '/api/v1/public/media/catalog') {
        callsA++;
        if (modeA === 'live-v1') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              catalog_version: 'live-swr-v1',
              models: [
                {
                  model: 'live-only-quantum-video-9',
                  kind: 'video',
                  description: 'Live-only model not in bundled snapshot',
                },
              ],
            }),
          );
          return;
        }
        if (modeA === 'live-v2') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              catalog_version: 'live-swr-v2',
              models: [
                {
                  model: 'live-only-quantum-video-10',
                  kind: 'video',
                },
              ],
            }),
          );
          return;
        }
        if (modeA === 'http-503') {
          res.writeHead(503, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'service_unavailable' }));
          return;
        }
        req.socket.destroy();
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const serverB = await startServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (req.method === 'GET' && url.pathname === '/api/v1/public/media/catalog') {
        callsB++;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            catalog_version: `origin-b-v${callsB}`,
            models: [{ model: 'origin-b-model', kind: 'image' }],
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    try {
      const originA = serverA.baseUrl;
      const originB = serverB.baseUrl;

      // (b) Cold cache (no prior live entry) + live fetch failure -> falls back to bundled snapshot
      modeA = 'http-503';
      const coldFallback = await fetchPublicMediaCatalog({ origin: originA, cacheTtlMs: 1_000 });
      assert.equal(coldFallback.source, 'snapshot');
      assert.equal(coldFallback.stale, true);
      assert.match(coldFallback.staleReason ?? '', /503/);
      assert.ok(coldFallback.models.length >= 24);
      assert.equal(coldFallback.byModel.has('live-only-quantum-video-9'), false);
      assert.equal(callsA, 1);

      // (a) Live catalog fetch succeeds -> fresh cache hit -> TTL expires -> live fetch fails (503 & network error)
      //     -> SWR serves the stale last-good live catalog instead of regressing to snapshot.generated.ts!
      modeA = 'live-v1';
      const live1 = await fetchPublicMediaCatalog({ origin: originA, cacheTtlMs: 1_000 });
      assert.equal(live1.source, 'live');
      assert.equal(live1.stale, false);
      assert.equal(live1.staleReason, undefined);
      assert.equal(live1.catalogVersion, 'live-swr-v1');
      assert.equal(live1.fetchedAt, fakeNow);
      assert.equal(live1.byModel.has('live-only-quantum-video-9'), true);
      assert.equal(callsA, 2);

      // Fresh hit before TTL expiry
      fakeNow += 500;
      const cachedHit = await fetchPublicMediaCatalog({ origin: originA, cacheTtlMs: 1_000 });
      assert.equal(cachedHit.source, 'cache');
      assert.equal(cachedHit.stale, false);
      assert.equal(cachedHit.catalogVersion, 'live-swr-v1');
      assert.equal(callsA, 2);

      // Advance past TTL -> live fetch returns HTTP 503 -> returns stale last-good live catalog
      fakeNow += 2_000;
      modeA = 'http-503';
      const stale503 = await fetchPublicMediaCatalog({ origin: originA, cacheTtlMs: 1_000 });
      assert.equal(stale503.source, 'live');
      assert.equal(stale503.stale, true);
      assert.match(stale503.staleReason ?? '', /503/);
      assert.equal(stale503.catalogVersion, 'live-swr-v1');
      assert.equal(stale503.fetchedAt, live1.fetchedAt);
      assert.equal(stale503.byModel.has('live-only-quantum-video-9'), true);
      assert.equal(callsA, 3);

      // Next call still retries revalidation (expiresAt was NOT extended) -> network error still returns stale live catalog
      modeA = 'network-error';
      const staleNetErr = await fetchPublicMediaCatalog({ origin: originA, cacheTtlMs: 1_000 });
      assert.equal(staleNetErr.source, 'live');
      assert.equal(staleNetErr.stale, true);
      assert.ok((staleNetErr.staleReason ?? '').length > 0);
      assert.equal(staleNetErr.catalogVersion, 'live-swr-v1');
      assert.equal(staleNetErr.byModel.has('live-only-quantum-video-9'), true);
      assert.equal(callsA, 4);

      // Upstream recovers -> revalidation succeeds and replaces stale entry with fresh live-v2
      fakeNow += 1_000;
      modeA = 'live-v2';
      const recovered = await fetchPublicMediaCatalog({ origin: originA, cacheTtlMs: 10_000 });
      assert.equal(recovered.source, 'live');
      assert.equal(recovered.stale, false);
      assert.equal(recovered.staleReason, undefined);
      assert.equal(recovered.catalogVersion, 'live-swr-v2');
      assert.equal(recovered.byModel.has('live-only-quantum-video-10'), true);
      assert.equal(callsA, 5);

      // (c) Targeted invalidation: populate originB as well, then invalidate ONLY originA (with trailing slash)
      const b1 = await fetchPublicMediaCatalog({ origin: originB, cacheTtlMs: 10_000 });
      assert.equal(b1.source, 'live');
      assert.equal(callsB, 1);

      assert.equal(invalidatePublicCatalogCache(`${originA}/`), true);
      assert.equal(invalidatePublicCatalogCache(originA), false);

      // originB remains cached (no network hit), while originA bypasses cache and hits live!
      const bCached = await fetchPublicMediaCatalog({ origin: originB, cacheTtlMs: 10_000 });
      assert.equal(bCached.source, 'cache');
      assert.equal(bCached.stale, false);
      assert.equal(callsB, 1);

      const aRefetched = await fetchPublicMediaCatalog({ origin: originA, cacheTtlMs: 10_000 });
      assert.equal(aRefetched.source, 'live');
      assert.equal(aRefetched.stale, false);
      assert.equal(callsA, 6);

      // (d) After invalidatePublicCatalogCache(originA), if subsequent live fetch fails, fall back to snapshot
      //     (must NOT serve the invalidated live entry!)
      assert.equal(invalidatePublicCatalogCache(originA), true);
      modeA = 'http-503';
      const afterInvalidateFail = await fetchPublicMediaCatalog({ origin: originA, cacheTtlMs: 10_000 });
      assert.equal(afterInvalidateFail.source, 'snapshot');
      assert.equal(afterInvalidateFail.stale, true);
      assert.match(afterInvalidateFail.staleReason ?? '', /503/);
      assert.equal(afterInvalidateFail.byModel.has('live-only-quantum-video-10'), false);
      assert.ok(afterInvalidateFail.models.length >= 24);
      assert.equal(callsA, 7);

      // Dedicated cache + cacheKey targeted invalidation and full clear
      const customCache = new Map<string, PublicCatalogCacheEntry>();
      const makeResp = (version: string) =>
        new Response(JSON.stringify({ catalog_version: version, models: [{ model: 'm-x', kind: 'image' }] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      await fetchPublicMediaCatalog({
        origin: 'https://custom-a.test',
        cache: customCache,
        fetcher: async () => makeResp('ca-1'),
      });
      await fetchPublicMediaCatalog({
        origin: 'https://custom-b.test',
        cache: customCache,
        cacheKey: 'tenant-b-key',
        fetcher: async () => makeResp('cb-1'),
      });
      assert.equal(customCache.size, 2);
      assert.equal(invalidatePublicCatalogCache(undefined, { cache: customCache, cacheKey: 'tenant-b-key' }), true);
      assert.equal(invalidatePublicCatalogCache(undefined, { cache: customCache, cacheKey: 'tenant-b-key' }), false);
      assert.equal(customCache.size, 1);
      assert.equal(invalidatePublicCatalogCache(undefined, { cache: customCache }), true);
      assert.equal(invalidatePublicCatalogCache(undefined, { cache: customCache }), false);
      assert.equal(customCache.size, 0);

      // Global originB should still be intact until omitted-origin global clear
      assert.equal(invalidatePublicCatalogCache(originB), true);
      assert.equal(invalidatePublicCatalogCache(), false);
    } finally {
      Date.now = realDateNow;
      serverA.server.close();
      serverA.server.closeAllConnections();
      serverB.server.close();
      serverB.server.closeAllConnections();
      clearPublicCatalogCache();
    }
  });

  it('invalidates client catalog cache via client.models.invalidateCache and on model_not_found / model_unavailable errors', async () => {
    clearPublicCatalogCache();
    let publicCalls = 0;
    let listModelsFailCode: string | undefined;

    const { server, baseUrl } = await startServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (req.method === 'GET' && url.pathname === '/api/v1/public/media/catalog') {
        publicCalls++;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            catalog_version: `client-pub-v${publicCalls}`,
            models: [{ model: 'tripo-3.0', kind: '3d' }],
          }),
        );
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/v1/media/models') {
        if (listModelsFailCode) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { code: listModelsFailCode, message: 'Model not found' } }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ models: [{ model: 'tripo-3.0', kind: '3d_generations', enabled: true, capabilities: {} }] }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/api/v1/media/pricing/estimate') {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            error: { code: 'invalid_request', param: 'model', message: 'unknown or unavailable model' },
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    try {
      const client = createMediaClient({ auth: 'sk_test', baseUrl, allowPrivateUrls: true });

      // 1. client.models.getPublicCatalog caches per client and invalidateCache removes it
      const p1 = await client.models.getPublicCatalog();
      const p2 = await client.models.getPublicCatalog();
      assert.equal(p1.source, 'live');
      assert.equal(p2.source, 'cache');
      assert.equal(publicCalls, 1);

      assert.equal(client.models.invalidateCache(), true);
      assert.equal(client.models.invalidateCache(), false);

      const p3 = await client.models.getPublicCatalog();
      assert.equal(p3.source, 'live');
      assert.equal(p3.catalogVersion, 'client-pub-v2');
      assert.equal(publicCalls, 2);

      // 2. pricing.estimate returning invalidReason='model_unavailable' invalidates catalog cache
      await assert.rejects(
        () => client.pricing.estimate({ model: 'retired-model-1' }),
        err => isMediaSdkError(err) && err.invalidReason === 'model_unavailable',
      );
      const p4 = await client.models.getPublicCatalog();
      assert.equal(p4.source, 'live');
      assert.equal(p4.catalogVersion, 'client-pub-v3');
      assert.equal(publicCalls, 3);

      // 3. models.list / models.describe catching model_not_found invalidates catalog cache
      listModelsFailCode = 'model_not_found';
      await assert.rejects(
        () => client.models.describe('retired-model-1', { maxAttempts: 1 }),
        err => isMediaSdkError(err) && err.code === 'model_not_found',
      );
      const p5 = await client.models.getPublicCatalog();
      assert.equal(p5.source, 'live');
      assert.equal(p5.catalogVersion, 'client-pub-v4');
      assert.equal(publicCalls, 4);
    } finally {
      server.close();
      server.closeAllConnections();
      clearPublicCatalogCache();
    }
  });

  it('honors snapshot: false in normalizeMediaModel without bleeding baked-in snapshot fields', () => {
    const bareSpeech = normalizeMediaModel(
      { model: 'elevenlabs-v3', kind: 'audio_speech', capabilities: {} },
      { snapshot: false, registry: false },
    );
    assert.equal(bareSpeech.sources.snapshot, false);
    assert.equal(bareSpeech.sources.registry, false);
    assert.equal(bareSpeech.audio?.voices, undefined);
    assert.deepEqual(bareSpeech.audio?.nativeParameters ?? {}, {});

    const slimImage = normalizeMediaModel(
      {
        model: 'gpt-image-2.6-flare',
        kind: 'image',
        capabilities: {
          profiles: {
            generations: {
              profiles: [
                { aspect_ratio: '1:1', resolution: '1K' },
                { aspect_ratio: '16:9', resolution: '1K' },
              ],
              default: { aspect_ratio: '1:1', resolution: '1K' },
            },
          },
          quality: { values: ['medium', 'high'] },
        },
      },
      { snapshot: false },
    );
    assert.equal(slimImage.sources.snapshot, false);
    assert.deepEqual(
      slimImage.image?.profiles?.generations?.profiles.map(p => p.aspect_ratio),
      ['1:1', '16:9'],
    );
    assert.deepEqual(slimImage.image?.quality?.values, ['medium', 'high']);
    assert.equal(slimImage.image?.nativeParameters?.mask_asset_id, undefined);
  });
});
