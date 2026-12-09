/**
 * Cross-consumer parity test proving `@opendesignai/media-sdk/capabilities` matches
 * OpenGame Local's `shared/generation-options.ts` and `shared/amr-media-contract.ts`
 * on every primary capability, resolution constraint, audio rule, and 3D contract.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  AMR_SPATIAL_FALLBACKS,
  AMR_VERIFIED_SPEECH_VOICES,
  getAmrSpatialOperationRequirement,
  isAmrFirstFrameRatioModel,
} from '../../../shared/amr-media-contract.ts';
import type { Model } from '../../../shared/gateway.ts';
import {
  compactImageProfileConstraints as ogCompactConstraints,
  compatibleImageResolutions as ogCompatibleResolutions,
  defaultVideoAudioEnabled as ogDefaultVideoAudio,
  generationOptions as ogGenerationOptions,
  videoAudioAlwaysOn as ogVideoAudioAlwaysOn,
} from '../../../shared/generation-options.ts';
import {
  createMediaClient,
  deterministicAttributionUuid,
  SUPPORTED_UPLOAD_MIME_TYPES,
} from '../src/index.ts';
import {
  compactImageProfileConstraints as sdkCompactConstraints,
  compatibleImageResolutions as sdkCompatibleResolutions,
  describeKnownModel,
  getModelFields,
  normalizeMediaModel,
} from '../src/capabilities/index.ts';

function toOpenGameModel(sdkModel: ReturnType<typeof describeKnownModel>): Model {
  assert.ok(sdkModel);
  const nativeOptions: Record<string, unknown> = {};
  if (sdkModel.image) {
    if (sdkModel.image.profiles) nativeOptions.profiles = sdkModel.image.profiles;
    if (sdkModel.image.sizes) nativeOptions.sizes = sdkModel.image.sizes;
    if (sdkModel.image.quality) nativeOptions.quality = sdkModel.image.quality;
    nativeOptions.max_input_images = sdkModel.image.maxInputImages;
  }
  if (sdkModel.video) {
    if (sdkModel.video.ratios) nativeOptions.ratios = sdkModel.video.ratios;
    if (sdkModel.video.resolutions) nativeOptions.resolutions = sdkModel.video.resolutions;
    if (sdkModel.video.durations) nativeOptions.durations = { values: sdkModel.video.durations.values, default: sdkModel.video.durations.default };
  }
  return {
    id: `account:${sdkModel.model}`,
    provider: 'account',
    modelId: sdkModel.model,
    name: sdkModel.displayName,
    modality: sdkModel.modality === 'world' ? '3d' : sdkModel.modality,
    ...(sdkModel.audio ? { audioKind: sdkModel.audio.audioKind } : {}),
    ...(sdkModel.inputs.acceptsImages ? { maxInputImages: sdkModel.inputs.maxImages } : {}),
    nativeOptions,
    defaults: {},
  } as Model;
}

describe('OpenGame Local <-> @opendesignai/media-sdk capability parity', () => {
  it('matches image compatible resolutions, asymmetric constraint groups, and primary fields', () => {
    for (const id of ['gpt-image-2.6-flare', 'nano-banana-2', 'nano-banana-3', 'seedream-5.5']) {
      const sdkModel = describeKnownModel(id)!;
      const ogModel = toOpenGameModel(sdkModel);

      for (const mode of ['generate', 'edit'] as const) {
        const isEdit = mode === 'edit';
        const ogOpts = ogGenerationOptions(ogModel, isEdit)!;
        const sdkPrimaryKeys = getModelFields(sdkModel, { mode, tier: 'primary' }).map(f => f.key);
        const ogKeys = ogOpts.fields.map(f => f.key);
        // Every primary field OpenGame shows is surfaced as a primary field by the SDK
        for (const key of ogKeys) {
          assert.ok(sdkPrimaryKeys.includes(key), `${id} (${mode}): SDK missing OpenGame primary key ${key}`);
        }
        assert.deepEqual(
          sdkCompatibleResolutions(sdkModel, '16:9', mode),
          ogCompatibleResolutions(ogModel, '16:9', isEdit),
          `${id} (${mode}) 16:9 compatible resolutions mismatch`,
        );
        assert.deepEqual(
          sdkCompactConstraints(sdkModel, mode),
          ogCompactConstraints(ogModel, isEdit),
          `${id} (${mode}) compact profile constraints mismatch`,
        );
      }
    }
  });

  it('matches video audioMode, defaultVideoAudioEnabled, firstFrameRatio, and primary controls', () => {
    for (const id of ['happywan', 'happywan-lite', 'wan-2.7', 'magi-2', 'doubao-seedance-2-5-260628']) {
      const sdkModel = describeKnownModel(id)!;
      const ogModel = toOpenGameModel(sdkModel);

      assert.equal(sdkModel.video?.audioMode === 'always_on', ogVideoAudioAlwaysOn(ogModel), `${id} alwaysOn`);
      assert.equal(sdkModel.video?.defaultAudioEnabled, ogDefaultVideoAudio(ogModel), `${id} defaultAudio`);
      assert.equal(sdkModel.video?.firstFrameFollowsInputRatio, isAmrFirstFrameRatioModel(id), `${id} firstFrameRatio`);

      const ogKeys = ogGenerationOptions(ogModel)?.fields.map(f => f.key) ?? [];
      const sdkPrimaryKeys = getModelFields(sdkModel, { tier: 'primary' }).map(f => f.key);
      assert.deepEqual(sdkPrimaryKeys, ogKeys, `${id} primary video fields`);
    }
  });

  it('matches verified speech voices, music/SFX bounds, and 3D/World spatial contracts', () => {
    for (const [speechId, expectedVoices] of Object.entries(AMR_VERIFIED_SPEECH_VOICES)) {
      const sdkModel = describeKnownModel(speechId)!;
      const sdkValues = sdkModel.audio?.voices?.map(v => v.value) ?? [];
      for (const expected of expectedVoices) {
        assert.ok(sdkValues.includes(expected.value), `${speechId} missing verified voice ${expected.value}`);
      }
    }

    for (const [spatialId, fallback] of Object.entries(AMR_SPATIAL_FALLBACKS)) {
      const sdkModel = describeKnownModel(spatialId)!;
      assert.deepEqual(sdkModel.spatial?.operations, fallback.operations, `${spatialId} operations mismatch`);
      if (fallback.meshFaceParam) {
        assert.equal(sdkModel.spatial?.meshFaceParam?.key, fallback.meshFaceParam.key);
        assert.equal(sdkModel.spatial?.meshFaceParam?.max, fallback.meshFaceParam.max);
      }
      if (fallback.operationRequirements) {
        for (const op of Object.keys(fallback.operationRequirements)) {
          const ogReq = getAmrSpatialOperationRequirement(spatialId, op)!;
          const sdkReq = sdkModel.spatial?.operationSpecs[op];
          assert.ok(sdkReq, `${spatialId}.${op} missing operationSpec`);
          if (ogReq.maxPromptLength !== undefined) {
            assert.equal(sdkReq.maxPromptLength, ogReq.maxPromptLength);
          }
          if (ogReq.requiredParams?.length) {
            assert.deepEqual(sdkReq.requiredParams, ogReq.requiredParams);
          }
          if (ogReq.anyOfParams?.length) {
            assert.deepEqual(sdkReq.anyOfParams, ogReq.anyOfParams);
          }
        }
      }
    }

    // Verify authenticated-row normalization preserves exact OpenGame parity for minimal server rows too
    const minimalRow = normalizeMediaModel({
      model: 'hy-3d-3.6',
      kind: '3d_generations',
      capabilities: {},
    });
    assert.deepEqual(minimalRow.spatial?.operations, AMR_SPATIAL_FALLBACKS['hy-3d-3.6'].operations);
  });

  it('matches AMR upload MIME contract, default config contract, and attribution UUID format', () => {
    assert.deepEqual(
      [...SUPPORTED_UPLOAD_MIME_TYPES],
      ['image/webp', 'image/jpeg', 'image/png', 'audio/wav', 'audio/mpeg', 'video/mp4', 'video/quicktime'],
    );
    const client = createMediaClient({ auth: 'tok' });
    assert.equal(client.config.origin, 'https://amr-api.open-design.ai');
    assert.equal(client.config.submitRetryPolicy, 'conservative');
    const derived = deterministicAttributionUuid('openmotion-job-parity');
    assert.match(derived, /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });
});
