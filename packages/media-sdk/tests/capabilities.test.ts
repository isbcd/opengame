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
  getModelFields,
  listKnownModels,
  normalizeMediaModel,
  prepareModelParameters,
  validateModelParameters,
} from '../src/capabilities/index.ts';
import { createMediaClient, isMediaSdkError } from '../src/index.ts';
import { createMediaRegistry, parseMediaRegistryPatch } from '../src/registry/index.ts';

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
});
