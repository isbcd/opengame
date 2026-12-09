/**
 * `@opendesignai/media-sdk/registry` — Optional pure-data transitional fallback registry.
 *
 * Runtime-agnostic (zero Node-only built-ins).
 * Holds ONLY missing ADR 0005 metadata (audio speech voices, measured `/images/edits` caps,
 * video audio/first-frame fallbacks, 3D/World operations & prompt limits).
 *
 * Key design principles:
 *   1. Pure data, deeply frozen — zero schema interpreters or client-side validation clones.
 *   2. Strict `server-wins`: explicit server fields (including empty `operations: []`) always win.
 *   3. Hot-extensible: call `createMediaRegistry({ overrides })` or `loadRemoteMediaRegistry(url)`
 *      so Cloud/Desktop apps can roll out new 3D models or voices without upgrading SDK versions.
 */

import { MediaSdkError } from '../errors.ts';
import type {
  ImageParameterSpec,
  MediaCatalogModel,
  MediaRegistry,
  MediaRegistryData,
  MediaRegistryPatch,
  MediaSpatialFallback,
  MediaSpeechVoice,
  MediaVideoAudioFallback,
} from '../types.ts';

/**
 * Pure-data model-specific fallback overrides consulted ONLY when live capabilities
 * and public catalog schemas omit those properties (and skipped entirely when `registry: false`).
 */
export type MediaModelFallbackOverride = {
  /** Fallback native image parameters if all live/snapshot/public sources omitted `parameters`. */
  readonly imageParameters?: Readonly<Record<string, ImageParameterSpec>>;
  /** Suppress legacy `size` fallback field when multi-ratio output profiles are absent. */
  readonly suppressImageSizeWithoutProfiles?: boolean;
  /** Fallback music minimum duration in seconds when live capabilities/public catalog do not specify one. */
  readonly musicMinDurationSeconds?: number;
  /** Fallback max reference images for spatial (3D/World) models when schema omits `max_input_images`/`maxItems`. */
  readonly spatialMaxInputImages?: number;
  /** Fallback per-parameter operation scopes for spatial models whose flat schema omits per-op scoping. */
  readonly spatialParamOperationScopes?: Readonly<Record<string, readonly string[]>>;
};

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    Object.freeze(value);
    for (const key of Object.keys(value as Record<string, unknown>)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
  }
  return value;
}

export const DEFAULT_AMR_REGISTRY_DATA: MediaRegistryData = deepFreeze({
  speechVoices: {
    'byteplus-tts-2': [
      { value: 'zh_female_vv_uranus_bigtts', label: 'Vivi · Chinese female' },
      { value: 'zh_male_m191_uranus_bigtts', label: 'Kian · Chinese male' },
      { value: 'zh_female_xiaohe_uranus_bigtts', label: 'Mindy · Chinese female' },
      { value: 'zh_female_xiaoxue_uranus_bigtts', label: 'Lyla · Chinese female' },
      { value: 'zh_female_liuchangnv_uranus_bigtts', label: 'Pearl · Chinese female' },
      { value: 'zh_female_tianmeitaozi_uranus_bigtts', label: 'Freya · Chinese female' },
      { value: 'zh_female_yuanqi_uranus_bigtts', label: 'Daisy · Chinese female' },
      { value: 'en_female_stokie_uranus_bigtts', label: 'Stokie · English female' },
      { value: 'en_male_tim_uranus_bigtts', label: 'Tim · English male' },
      { value: 'en_female_jenny_uranus_bigtts', label: 'Jenny · English female' },
    ],
    'elevenlabs-v3': [
      {
        value: '21m00Tcm4TlvDq8ikWAM',
        label: 'Rachel · Female',
        previewUrl: 'https://storage.googleapis.com/eleven-public-prod/premade/voices/21m00Tcm4TlvDq8ikWAM/df6788f9-5c96-470d-8312-aab3b3d8f50a.mp3',
      },
      {
        value: 'JBFqnCBsd6RMkjVDRZzb',
        label: 'George · Male',
        previewUrl: 'https://storage.googleapis.com/eleven-public-prod/premade/voices/JBFqnCBsd6RMkjVDRZzb/e6206d1a-0721-4787-aafb-06a6e705cac5.mp3',
      },
      {
        value: 'EXAVITQu4vr4xnSDxMaL',
        label: 'Sarah · Female',
        previewUrl: 'https://storage.googleapis.com/eleven-public-prod/premade/voices/EXAVITQu4vr4xnSDxMaL/01a3e33c-6e99-4ee7-8543-ff2216a32186.mp3',
      },
      {
        value: 'pNInz6obpgDQGcFmaJgB',
        label: 'Adam · Male',
        previewUrl: 'https://storage.googleapis.com/eleven-public-prod/premade/voices/pNInz6obpgDQGcFmaJgB/d6905d7a-dd26-4187-bfff-1bd3a5ea7cac.mp3',
      },
      {
        value: 'nPczCjzI2devNBz1zQrb',
        label: 'Brian · Male',
        previewUrl: 'https://storage.googleapis.com/eleven-public-prod/premade/voices/nPczCjzI2devNBz1zQrb/2dd3e72c-4fd3-42f1-93ea-abc5d4e5aa1d.mp3',
      },
      {
        value: 'pFZP5JQG7iQjIQuC4Bku',
        label: 'Lily · Female',
        previewUrl: 'https://storage.googleapis.com/eleven-public-prod/premade/voices/pFZP5JQG7iQjIQuC4Bku/89b68b35-b3dd-4348-a84a-a3c13a3c2b30.mp3',
      },
    ],
  },
  imageReferenceCaps: {
    'gpt-image-2.6-sunburst': 16,
    'gpt-image-2.6-flare': 16,
    'seedream-5.0-flash': 10,
    'seedream-5.5': 10,
  },
  videoAudioFallbacks: {
    'wan-2.7': 'always_on',
    'magi-2': 'always_on',
    'doubao-seedance-2-5-260628': 'toggle_on',
    'doubao-seedance-2-5-flash-261115': 'toggle_on',
  },
  firstFrameRatioModels: [
    'wan-2.7',
    'doubao-seedance-2-5-260628',
    'doubao-seedance-2-5-flash-261115',
  ],
  spatialFallbacks: {
    'tripo-3.0': {
      kind: '3d_generations',
      displayName: 'Tripo 3D v3 (GLB + PBR + optional rig/retarget)',
      operations: [
        'text_to_model',
        'image_to_model',
        'multiview_to_model',
        'rig',
        'retarget',
        'rig_retarget',
        'decimate',
        'texture',
        'convert',
        'segment',
        'smartsegment',
        'complete',
        'uv',
        'edit',
      ],
    },
    'hy-3d-3.6': {
      kind: '3d_generations',
      displayName: 'Hunyuan 3D 3.6 (GLB/OBJ/FBX + PBR + Retopo/Rig)',
      operations: [
        'text_to_model',
        'image_to_model',
        'multiview_to_model',
        'retopology',
        'component',
        'texture',
        'uv',
        'rig',
        'motion',
        'format',
      ],
      limits: { max_prompt_length: 1024, motion_max_prompt_length: 128 },
      meshFaceParam: {
        key: 'face_count',
        min: 1000,
        max: 2_000_000,
        defaultValue: 2_000_000,
      },
      operationRequirements: {
        retopology: { anyOfParams: [['file_3d'], ['original_model_task_id']] },
        component: { anyOfParams: [['file'], ['original_model_task_id']] },
        texture: { anyOfParams: [['file_3d'], ['original_model_task_id']] },
        uv: { anyOfParams: [['file'], ['original_model_task_id']] },
        rig: { anyOfParams: [['file_3d'], ['original_model_task_id']] },
        format: {
          requiredParams: ['format'],
          anyOfParams: [['file'], ['original_model_task_id']],
        },
        motion: { maxPromptLength: 128 },
      },
    },
    'worldlabs-atlas': {
      kind: 'world_generations',
      displayName: 'World Labs Atlas v2 (Scene frames, RGB-D, Splats & Mesh)',
      operations: [
        'atlasTextToImage',
        'images2PosedRGBD',
        'atlasGenerate',
        'atlasChisel',
        'posedImages2Splats',
        'splats2Mesh',
      ],
    },
  },
});

export const EMPTY_MEDIA_REGISTRY_DATA: MediaRegistryData = deepFreeze({
  speechVoices: {},
  imageReferenceCaps: {},
  videoAudioFallbacks: {},
  firstFrameRatioModels: [],
  spatialFallbacks: {},
});

const HY_3D_FALLBACK_BASE_OPS = Object.freeze(['text_to_model', 'image_to_model', 'multiview_to_model'] as const);
const HY_3D_FALLBACK_POST_OPS = Object.freeze(['retopology', 'component', 'texture', 'uv', 'rig', 'format'] as const);

export const DEFAULT_AMR_MODEL_FALLBACK_OVERRIDES: Readonly<Record<string, MediaModelFallbackOverride>> = deepFreeze({
  'gpt-image-2.6-flare': {
    imageParameters: {
      background: { type: 'enum', values: ['transparent'] },
    },
    suppressImageSizeWithoutProfiles: true,
  },
  'gpt-image-2.6-sunburst': {
    imageParameters: {
      background: { type: 'enum', values: ['transparent'] },
    },
    suppressImageSizeWithoutProfiles: true,
  },
  'elevenlabs-music-v2': {
    musicMinDurationSeconds: 3,
  },
  'hy-3d-3.6': {
    spatialMaxInputImages: 8,
    spatialParamOperationScopes: {
      generate_type: HY_3D_FALLBACK_BASE_OPS,
      face_count: HY_3D_FALLBACK_BASE_OPS,
      face_strict_mode: HY_3D_FALLBACK_BASE_OPS,
      style: ['text_to_model'],
      enable_pbr: HY_3D_FALLBACK_BASE_OPS,
      seam_less: HY_3D_FALLBACK_BASE_OPS,
      tex_res: HY_3D_FALLBACK_BASE_OPS,
      tex_fmt: HY_3D_FALLBACK_BASE_OPS,
      bake_lighting: HY_3D_FALLBACK_BASE_OPS,
      ao_strength: ['multiview_to_model'],
      result_format: HY_3D_FALLBACK_BASE_OPS,
      image_url: ['image_to_model'],
      image_base64: ['image_to_model'],
      view_types: ['multiview_to_model'],
      multi_view_images: ['multiview_to_model'],
      file: ['uv', 'component', 'format'],
      file_3d: ['retopology', 'texture', 'rig'],
      polygon_type: ['retopology'],
      face_level: ['retopology'],
      motion_type: ['rig'],
      image: ['texture'],
      texture_size: ['texture'],
      duration: ['motion'],
      enable_mesh: ['motion'],
      original_model_task_id: HY_3D_FALLBACK_POST_OPS,
      original_model_artifact: HY_3D_FALLBACK_POST_OPS,
      format: ['format'],
    },
  },
});

const EMPTY_MODEL_FALLBACK_OVERRIDES: Readonly<Record<string, MediaModelFallbackOverride>> = Object.freeze({});
const registryModelFallbacks = new WeakMap<MediaRegistry, Readonly<Record<string, MediaModelFallbackOverride>>>();

function cloneModelFallbackOverride(entry: MediaModelFallbackOverride): MediaModelFallbackOverride {
  const imageParameters = entry.imageParameters
    ? Object.fromEntries(
        Object.entries(entry.imageParameters).map(([k, spec]) => [
          k,
          {
            ...spec,
            ...(spec.values ? { values: [...spec.values] } : {}),
            ...(spec.operations ? { operations: [...spec.operations] } : {}),
            ...(spec.requires_format ? { requires_format: [...spec.requires_format] } : {}),
            ...(spec.disallowed_formats_when
              ? {
                  disallowed_formats_when: Object.fromEntries(
                    Object.entries(spec.disallowed_formats_when).map(([vk, arr]) => [vk, [...arr]]),
                  ),
                }
              : {}),
            ...(spec.required_input_mime_types_when
              ? {
                  required_input_mime_types_when: Object.fromEntries(
                    Object.entries(spec.required_input_mime_types_when).map(([vk, arr]) => [vk, [...arr]]),
                  ),
                }
              : {}),
          },
        ]),
      )
    : undefined;
  const spatialParamOperationScopes = entry.spatialParamOperationScopes
    ? Object.fromEntries(
        Object.entries(entry.spatialParamOperationScopes).map(([k, ops]) => [k, [...ops]]),
      )
    : undefined;
  return {
    ...(imageParameters ? { imageParameters } : {}),
    ...(entry.suppressImageSizeWithoutProfiles !== undefined
      ? { suppressImageSizeWithoutProfiles: entry.suppressImageSizeWithoutProfiles }
      : {}),
    ...(entry.musicMinDurationSeconds !== undefined
      ? { musicMinDurationSeconds: entry.musicMinDurationSeconds }
      : {}),
    ...(entry.spatialMaxInputImages !== undefined
      ? { spatialMaxInputImages: entry.spatialMaxInputImages }
      : {}),
    ...(spatialParamOperationScopes ? { spatialParamOperationScopes } : {}),
  };
}

function mergeModelFallbacks(
  base: Readonly<Record<string, MediaModelFallbackOverride>>,
  patch?: Readonly<Record<string, MediaModelFallbackOverride>>,
): Readonly<Record<string, MediaModelFallbackOverride>> {
  if (!patch) return base;
  const out: Record<string, MediaModelFallbackOverride> = {};
  for (const [modelId, entry] of Object.entries(base)) {
    out[modelId] = cloneModelFallbackOverride(entry);
  }
  for (const [modelId, entry] of Object.entries(patch)) {
    const existing = out[modelId];
    const cloned = cloneModelFallbackOverride(entry);
    out[modelId] = existing
      ? {
          ...existing,
          ...cloned,
          ...(existing.imageParameters || cloned.imageParameters
            ? { imageParameters: { ...(existing.imageParameters ?? {}), ...(cloned.imageParameters ?? {}) } }
            : {}),
          ...(existing.spatialParamOperationScopes || cloned.spatialParamOperationScopes
            ? {
                spatialParamOperationScopes: {
                  ...(existing.spatialParamOperationScopes ?? {}),
                  ...(cloned.spatialParamOperationScopes ?? {}),
                },
              }
            : {}),
        }
      : cloned;
  }
  return deepFreeze(out);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function mergeRegistryData(base: MediaRegistryData, patch?: MediaRegistryPatch): MediaRegistryData {
  if (!patch) return base;
  const speechVoices: Record<string, readonly MediaSpeechVoice[]> = { ...base.speechVoices };
  if (patch.speechVoices) {
    for (const [modelId, voices] of Object.entries(patch.speechVoices)) {
      speechVoices[modelId] = voices.map(v => ({ ...v }));
    }
  }
  const imageReferenceCaps: Record<string, number> = {
    ...base.imageReferenceCaps,
    ...(patch.imageReferenceCaps ?? {}),
  };
  const videoAudioFallbacks: Record<string, MediaVideoAudioFallback> = {
    ...base.videoAudioFallbacks,
    ...(patch.videoAudioFallbacks ?? {}),
  };
  const firstFrameRatioModels = patch.firstFrameRatioModels
    ? [...new Set([...base.firstFrameRatioModels, ...patch.firstFrameRatioModels])]
    : [...base.firstFrameRatioModels];
  const spatialFallbacks: Record<string, MediaSpatialFallback> = { ...base.spatialFallbacks };
  if (patch.spatialFallbacks) {
    for (const [modelId, entry] of Object.entries(patch.spatialFallbacks)) {
      spatialFallbacks[modelId] = {
        ...entry,
        operations: [...entry.operations],
        ...(entry.limits ? { limits: { ...entry.limits } } : {}),
        ...(entry.meshFaceParam ? { meshFaceParam: { ...entry.meshFaceParam } } : {}),
        ...(entry.parameters ? { parameters: entry.parameters.map(p => ({ ...p, ...(p.enum ? { enum: [...p.enum] } : {}) })) } : {}),
        ...(entry.operationRequirements ? { operationRequirements: { ...entry.operationRequirements } } : {}),
      };
    }
  }
  return deepFreeze({
    speechVoices,
    imageReferenceCaps,
    videoAudioFallbacks,
    firstFrameRatioModels,
    spatialFallbacks,
  });
}

function serverDeclaredSpatialOperations(model: MediaCatalogModel): boolean {
  if (Array.isArray(model.operations)) return true;
  if (isRecord(model.capabilities) && Array.isArray(model.capabilities.operations)) return true;
  return false;
}

function buildRegistry(
  data: MediaRegistryData,
  modelFallbacks: Readonly<Record<string, MediaModelFallbackOverride>> = EMPTY_MODEL_FALLBACK_OVERRIDES,
): MediaRegistry {
  const firstFrameSet = new Set(data.firstFrameRatioModels);

  const registry: MediaRegistry = {
    data,
    getSpeechVoices(modelId: string): MediaSpeechVoice[] | undefined {
      if (!Object.hasOwn(data.speechVoices, modelId)) return undefined;
      return data.speechVoices[modelId].map(v => ({ ...v }));
    },
    getImageReferenceCap(modelId: string): number | undefined {
      return Object.hasOwn(data.imageReferenceCaps, modelId)
        ? data.imageReferenceCaps[modelId]
        : undefined;
    },
    getVideoAudioFallback(modelId: string): MediaVideoAudioFallback | undefined {
      return Object.hasOwn(data.videoAudioFallbacks, modelId)
        ? data.videoAudioFallbacks[modelId]
        : undefined;
    },
    isFirstFrameRatioModel(modelId: string): boolean {
      return firstFrameSet.has(modelId);
    },
    getSpatialFallback(modelId: string): MediaSpatialFallback | undefined {
      if (!Object.hasOwn(data.spatialFallbacks, modelId)) return undefined;
      const entry = data.spatialFallbacks[modelId];
      return {
        ...entry,
        operations: [...entry.operations],
        ...(entry.limits ? { limits: { ...entry.limits } } : {}),
        ...(entry.meshFaceParam ? { meshFaceParam: { ...entry.meshFaceParam } } : {}),
        ...(entry.parameters ? { parameters: entry.parameters.map(p => ({ ...p, ...(p.enum ? { enum: [...p.enum] } : {}) })) } : {}),
        ...(entry.operationRequirements ? { operationRequirements: { ...entry.operationRequirements } } : {}),
      };
    },
    patchCatalogModel(model: MediaCatalogModel): MediaCatalogModel {
      if (model.kind === '3d_generations' || model.kind === 'world_generations') {
        if (!Object.hasOwn(data.spatialFallbacks, model.model)) return model;
        const fallback = data.spatialFallbacks[model.model];
        if (fallback.kind !== model.kind) return model;

        const hasOps = serverDeclaredSpatialOperations(model);
        const serverHasLabel = typeof model.display_name === 'string' && model.display_name.trim().length > 0;
        const serverLimits = isRecord(model.limits) ? model.limits : undefined;
        const serverHasPromptLimit = typeof serverLimits?.max_prompt_length === 'number' && serverLimits.max_prompt_length > 0;
        const serverHasMotionLimit = typeof serverLimits?.motion_max_prompt_length === 'number' && serverLimits.motion_max_prompt_length > 0;
        const needsPrompt = fallback.limits?.max_prompt_length !== undefined && !serverHasPromptLimit;
        const needsMotion = fallback.limits?.motion_max_prompt_length !== undefined && !serverHasMotionLimit;

        if (hasOps && serverHasLabel && !needsPrompt && !needsMotion) return model;

        const nextLimits = needsPrompt || needsMotion
          ? {
              ...(serverLimits ?? {}),
              ...(needsPrompt ? { max_prompt_length: fallback.limits!.max_prompt_length } : {}),
              ...(needsMotion ? { motion_max_prompt_length: fallback.limits!.motion_max_prompt_length } : {}),
            }
          : model.limits;

        return {
          ...model,
          ...(!serverHasLabel ? { display_name: fallback.displayName } : {}),
          ...(!hasOps ? { operations: [...fallback.operations] } : {}),
          ...(nextLimits ? { limits: nextLimits } : {}),
        };
      }

      if (model.kind === 'image') {
        const cap = Object.hasOwn(data.imageReferenceCaps, model.model)
          ? data.imageReferenceCaps[model.model]
          : undefined;
        if (cap === undefined) return model;
        const caps = isRecord(model.capabilities) ? model.capabilities : {};
        // Strict server-wins: explicit max_input_images (including 0) is never overridden.
        if (typeof caps.max_input_images === 'number' || caps.edits !== true) return model;
        return {
          ...model,
          capabilities: { ...caps, max_input_images: cap },
        };
      }

      return model;
    },
    extend(patch: MediaRegistryPatch): MediaRegistry {
      return buildRegistry(mergeRegistryData(data, patch), modelFallbacks);
    },
  };

  const frozen = Object.freeze(registry);
  registryModelFallbacks.set(frozen, modelFallbacks);
  return frozen;
}

/** Look up data-driven fallback-only model overrides attached to a `MediaRegistry` instance. */
export function getRegistryModelFallbackOverride(
  registry: MediaRegistry,
  modelId: string,
): MediaModelFallbackOverride | undefined {
  const map = registryModelFallbacks.get(registry);
  if (!map || !Object.hasOwn(map, modelId)) return undefined;
  return map[modelId];
}

/** Create a frozen AMR fallback registry with optional caller/remote overrides. */
export function createMediaRegistry(options?: {
  readonly base?: MediaRegistryData;
  readonly overrides?: MediaRegistryPatch;
  readonly modelFallbacks?: Readonly<Record<string, MediaModelFallbackOverride>>;
}): MediaRegistry {
  const usesDefaultBase = options?.base === undefined || options.base === DEFAULT_AMR_REGISTRY_DATA;
  const base = options?.base ?? DEFAULT_AMR_REGISTRY_DATA;
  const baseFallbacks = usesDefaultBase ? DEFAULT_AMR_MODEL_FALLBACK_OVERRIDES : EMPTY_MODEL_FALLBACK_OVERRIDES;
  return buildRegistry(
    mergeRegistryData(base, options?.overrides),
    mergeModelFallbacks(baseFallbacks, options?.modelFallbacks),
  );
}

/** Frozen empty no-op registry used when callers explicitly disable registry fallbacks (`registry: false`). */
export const emptyMediaRegistry: MediaRegistry = createMediaRegistry({ base: EMPTY_MEDIA_REGISTRY_DATA });

export const defaultAmrRegistry: MediaRegistry = createMediaRegistry();

/** Sanitize untrusted remote JSON into a validated `MediaRegistryPatch` (ignoring malformed entries). */
export function parseMediaRegistryPatch(raw: unknown): MediaRegistryPatch {
  if (!isRecord(raw)) {
    throw new MediaSdkError('Remote media registry patch must be a JSON object', {
      code: 'invalid_registry_patch',
      source: 'local',
    });
  }
  const patch: {
    speechVoices?: Record<string, MediaSpeechVoice[]>;
    imageReferenceCaps?: Record<string, number>;
    videoAudioFallbacks?: Record<string, MediaVideoAudioFallback>;
    firstFrameRatioModels?: string[];
    spatialFallbacks?: Record<string, MediaSpatialFallback>;
  } = {};

  if (isRecord(raw.speechVoices)) {
    const out: Record<string, MediaSpeechVoice[]> = {};
    for (const [modelId, list] of Object.entries(raw.speechVoices)) {
      if (!Array.isArray(list)) continue;
      const voices: MediaSpeechVoice[] = [];
      for (const item of list) {
        if (!isRecord(item) || typeof item.value !== 'string' || typeof item.label !== 'string') continue;
        voices.push({
          value: item.value.trim(),
          label: item.label.trim(),
          ...(typeof item.previewUrl === 'string' && item.previewUrl.trim() ? { previewUrl: item.previewUrl.trim() } : {}),
        });
      }
      if (voices.length) out[modelId] = voices;
    }
    if (Object.keys(out).length) patch.speechVoices = out;
  }

  if (isRecord(raw.imageReferenceCaps)) {
    const out: Record<string, number> = {};
    for (const [modelId, cap] of Object.entries(raw.imageReferenceCaps)) {
      if (typeof cap === 'number' && Number.isInteger(cap) && cap >= 0 && cap <= 100) {
        out[modelId] = cap;
      }
    }
    if (Object.keys(out).length) patch.imageReferenceCaps = out;
  }

  if (isRecord(raw.videoAudioFallbacks)) {
    const out: Record<string, MediaVideoAudioFallback> = {};
    for (const [modelId, mode] of Object.entries(raw.videoAudioFallbacks)) {
      if (mode === 'always_on' || mode === 'toggle_on') out[modelId] = mode;
    }
    if (Object.keys(out).length) patch.videoAudioFallbacks = out;
  }

  if (Array.isArray(raw.firstFrameRatioModels)) {
    const list = raw.firstFrameRatioModels.filter((m): m is string => typeof m === 'string' && m.trim().length > 0);
    if (list.length) patch.firstFrameRatioModels = list;
  }

  if (isRecord(raw.spatialFallbacks)) {
    const out: Record<string, MediaSpatialFallback> = {};
    for (const [modelId, item] of Object.entries(raw.spatialFallbacks)) {
      if (!isRecord(item)) continue;
      if (item.kind !== '3d_generations' && item.kind !== 'world_generations') continue;
      if (typeof item.displayName !== 'string' || !Array.isArray(item.operations)) continue;
      const operations = item.operations.filter((op): op is string => typeof op === 'string' && op.trim().length > 0);
      if (!operations.length) continue;
      const limits = isRecord(item.limits)
        ? {
            ...(typeof item.limits.max_prompt_length === 'number' && item.limits.max_prompt_length > 0
              ? { max_prompt_length: Math.floor(item.limits.max_prompt_length) }
              : {}),
            ...(typeof item.limits.motion_max_prompt_length === 'number' && item.limits.motion_max_prompt_length > 0
              ? { motion_max_prompt_length: Math.floor(item.limits.motion_max_prompt_length) }
              : {}),
          }
        : undefined;
      const meshFaceParam: MediaSpatialFallback['meshFaceParam'] =
        isRecord(item.meshFaceParam) &&
        (item.meshFaceParam.key === 'face_count' || item.meshFaceParam.key === 'face_limit') &&
        typeof item.meshFaceParam.min === 'number' &&
        typeof item.meshFaceParam.max === 'number'
          ? {
              key: item.meshFaceParam.key,
              min: Math.floor(item.meshFaceParam.min),
              max: Math.floor(item.meshFaceParam.max),
              ...(typeof item.meshFaceParam.defaultValue === 'number'
                ? { defaultValue: Math.floor(item.meshFaceParam.defaultValue) }
                : {}),
            }
          : undefined;
      const parameters = Array.isArray(item.parameters)
        ? item.parameters
            .filter(p => isRecord(p) && typeof p.key === 'string' && p.key.trim().length > 0)
            .map(p => ({
              key: (p.key as string).trim(),
              ...(typeof p.type === 'string' ? { type: p.type } : {}),
              ...(Array.isArray(p.enum)
                ? {
                    enum: (p.enum as unknown[]).filter(
                      (v): v is string | number | boolean =>
                        typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean',
                    ),
                  }
                : {}),
              ...(typeof p.default === 'string' || typeof p.default === 'number' || typeof p.default === 'boolean'
                ? { default: p.default }
                : {}),
              ...(typeof p.min === 'number' ? { min: p.min } : {}),
              ...(typeof p.max === 'number' ? { max: p.max } : {}),
              ...(typeof p.required === 'boolean' ? { required: p.required } : {}),
              ...(typeof p.description === 'string' ? { description: p.description } : {}),
            }))
        : undefined;
      const operationRequirements = isRecord(item.operationRequirements)
        ? Object.fromEntries(
            Object.entries(item.operationRequirements)
              .filter(([, req]) => isRecord(req))
              .map(([op, req]) => {
                const r = req as Record<string, unknown>;
                return [
                  op,
                  {
                    ...(Array.isArray(r.requiredParams)
                      ? { requiredParams: r.requiredParams.filter((k): k is string => typeof k === 'string') }
                      : {}),
                    ...(Array.isArray(r.anyOfParams)
                      ? {
                          anyOfParams: r.anyOfParams
                            .filter(Array.isArray)
                            .map(grp => grp.filter((k): k is string => typeof k === 'string'))
                            .filter(grp => grp.length > 0),
                        }
                      : {}),
                    ...(typeof r.maxPromptLength === 'number' && r.maxPromptLength > 0
                      ? { maxPromptLength: Math.floor(r.maxPromptLength) }
                      : {}),
                  },
                ];
              }),
          )
        : undefined;
      out[modelId] = {
        kind: item.kind,
        displayName: item.displayName.trim(),
        operations,
        ...(limits && Object.keys(limits).length ? { limits } : {}),
        ...(meshFaceParam ? { meshFaceParam } : {}),
        ...(parameters?.length ? { parameters } : {}),
        ...(operationRequirements && Object.keys(operationRequirements).length ? { operationRequirements } : {}),
      };
    }
    if (Object.keys(out).length) patch.spatialFallbacks = out;
  }

  return patch;
}

/**
 * Fetch a remote JSON registry patch and layer it over `DEFAULT_AMR_REGISTRY_DATA`.
 * Enables zero-SDK-upgrade onboarding of new AMR 3D/World models or TTS voices.
 */
export async function loadRemoteMediaRegistry(
  url: string,
  options: {
    readonly fetcher?: typeof fetch;
    readonly headers?: Record<string, string>;
    readonly signal?: AbortSignal;
    readonly base?: MediaRegistry;
  } = {},
): Promise<MediaRegistry> {
  const fetcher = options.fetcher ?? globalThis.fetch.bind(globalThis);
  const response = await fetcher(url, {
    method: 'GET',
    headers: options.headers,
    signal: options.signal,
  });
  if (!response.ok) {
    throw new MediaSdkError(`Failed to load remote media registry HTTP ${response.status}`, {
      code: 'registry_fetch_failed',
      source: 'download',
      status: response.status,
      retryable: response.status === 429 || response.status >= 500,
    });
  }
  const json = (await response.json()) as unknown;
  const patch = parseMediaRegistryPatch(json);
  return (options.base ?? defaultAmrRegistry).extend(patch);
}
