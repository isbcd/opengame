import type { MediaModelLimits } from './gateway.ts';
import {
  DEFAULT_AMR_REGISTRY_DATA,
  defaultAmrRegistry,
} from '../packages/media-sdk/src/registry/index.ts';
import {
  describeKnownModel,
  getModelFields,
  sortQualityValues,
} from '../packages/media-sdk/src/capabilities/index.ts';
import type { MediaCatalogModel } from '../packages/media-sdk/src/types.ts';

/**
 * AMR MEDIA CONTRACT ADAPTER — DELEGATES TO `@opendesignai/media-sdk`
 *
 * All AMR fallback voices, image reference caps, video audio/first-frame metadata, and
 * 3D/World spatial operation/parameter contracts now live in the single shared
 * `@opendesignai/media-sdk` package (`packages/media-sdk`) so Cloud, OpenGame Local,
 * and future OpenDesign products share one canonical source of truth.
 */

export type AmrSpeechVoice = {
  readonly value: string;
  readonly label: string;
  readonly previewUrl?: string;
};

export type AmrVideoAudioFallback = 'always_on' | 'toggle_on';

export type AmrSpatialParameter = {
  readonly key: string;
  readonly type?: string;
  readonly enum?: readonly (string | number | boolean)[];
  readonly default?: string | number | boolean;
  readonly min?: number;
  readonly max?: number;
  readonly required?: boolean;
  readonly description?: string;
};

export type AmrSpatialMeshFaceParam = {
  readonly key: 'face_count' | 'face_limit';
  readonly min: number;
  readonly max: number;
  readonly defaultValue?: number;
};

export type AmrSpatialOperationRequirement = {
  /** Keys inside `parameters` unconditionally required for this operation. */
  readonly requiredParams?: readonly string[];
  /** Groups of keys inside `parameters` where at least one group must be completely present. */
  readonly anyOfParams?: readonly (readonly string[])[];
  /** Per-operation prompt character limit when tighter than `limits.max_prompt_length`. */
  readonly maxPromptLength?: number;
};

export type AmrSpatialFallback = {
  readonly kind: '3d_generations' | 'world_generations';
  readonly displayName: string;
  readonly operations: readonly string[];
  readonly limits?: Readonly<Pick<MediaModelLimits, 'max_prompt_length' | 'motion_max_prompt_length'>>;
  readonly meshFaceParam?: AmrSpatialMeshFaceParam;
  readonly parameters?: readonly AmrSpatialParameter[];
  readonly operationRequirements?: Readonly<Record<string, AmrSpatialOperationRequirement>>;
};

// ── 1. Verified Speech Voices (backed by @opendesignai/media-sdk/registry) ───

export const AMR_VERIFIED_SPEECH_VOICES: Readonly<Record<string, readonly AmrSpeechVoice[]>> =
  DEFAULT_AMR_REGISTRY_DATA.speechVoices;

export function getAmrVerifiedSpeechVoices(modelId: unknown): { value: string; label: string; previewUrl?: string }[] | undefined {
  if (typeof modelId !== 'string') return undefined;
  return defaultAmrRegistry.getSpeechVoices(modelId);
}

// ── 2. Measured Image Edit Reference Caps ────────────────────────────────────

export function getAmrImageReferenceCap(modelId: unknown): number | undefined {
  if (typeof modelId !== 'string') return undefined;
  return defaultAmrRegistry.getImageReferenceCap(modelId);
}

// ── 3. Video Missing-Field Fallbacks ─────────────────────────────────────────

export function getAmrVideoAudioFallback(modelId: unknown): AmrVideoAudioFallback | undefined {
  if (typeof modelId !== 'string') return undefined;
  return defaultAmrRegistry.getVideoAudioFallback(modelId);
}

export function isAmrFirstFrameRatioModel(modelId: unknown): boolean {
  return typeof modelId === 'string' && defaultAmrRegistry.isFirstFrameRatioModel(modelId);
}

// ── 4. Spatial (3D & World) Contracts (backed by @opendesignai/media-sdk) ────

/** Formats accepted and advertised by OpenGame `3d-asset` (Three.js binary `.glb` import only). */
export const AMR_SPATIAL_GLB_FORMATS: readonly string[] = Object.freeze(['GLB']);

/** Highlighted OpenGame 3D discoverable parameters filtered for Three.js GLB-only asset ingestion. */
const OPENGAME_HY3D_DISCOVERABLE_KEYS = new Set([
  'face_count',
  'face_level',
  'enable_pbr',
  'tex_res',
  'result_format',
  'format',
  'original_model_task_id',
]);

function buildOpenGameSpatialParameters(modelId: string): readonly AmrSpatialParameter[] | undefined {
  if (modelId !== 'hy-3d-3.6') return undefined;
  const known = describeKnownModel(modelId);
  if (!known) return undefined;
  const fields = getModelFields(known, { allowedSpatialFormats: AMR_SPATIAL_GLB_FORMATS })
    .filter(field => OPENGAME_HY3D_DISCOVERABLE_KEYS.has(field.key));
  if (!fields.length) return undefined;
  return Object.freeze(
    fields.map(field => {
      const rawEnum = field.choices?.length ? field.choices.map(c => c.value) : undefined;
      const orderedEnum =
        field.key === 'face_level' && rawEnum?.every((v): v is string => typeof v === 'string')
          ? sortQualityValues(rawEnum)
          : rawEnum;
      return Object.freeze({
        key: field.key,
        type: field.type === 'enum' ? 'string' : field.type,
        ...(orderedEnum?.length ? { enum: Object.freeze(orderedEnum) } : {}),
        ...(field.default !== undefined ? { default: field.default } : {}),
        ...(field.min !== undefined ? { min: field.min } : {}),
        ...(field.max !== undefined ? { max: field.max } : {}),
        ...(field.required ? { required: true } : {}),
        ...(field.description ? { description: field.description } : {}),
      });
    }),
  );
}

export const AMR_SPATIAL_FALLBACKS: Readonly<Record<string, AmrSpatialFallback>> = Object.freeze(
  Object.fromEntries(
    Object.entries(DEFAULT_AMR_REGISTRY_DATA.spatialFallbacks).map(([modelId, entry]) => {
      const parameters = buildOpenGameSpatialParameters(modelId);
      return [
        modelId,
        Object.freeze({
          ...entry,
          ...(parameters ? { parameters } : {}),
        }),
      ];
    }),
  ),
);

export function getAmrSpatialFallbackLabel(modelId: unknown): string | undefined {
  if (typeof modelId !== 'string') return undefined;
  return defaultAmrRegistry.getSpatialFallback(modelId)?.displayName;
}

export function getAmrSpatialMeshFaceParam(modelId: unknown): AmrSpatialMeshFaceParam | undefined {
  if (typeof modelId !== 'string') return undefined;
  return defaultAmrRegistry.getSpatialFallback(modelId)?.meshFaceParam;
}

export function getAmrSpatialParameters(modelId: unknown): AmrSpatialParameter[] | undefined {
  if (typeof modelId !== 'string' || !Object.hasOwn(AMR_SPATIAL_FALLBACKS, modelId)) return undefined;
  const params = AMR_SPATIAL_FALLBACKS[modelId].parameters;
  if (!params?.length) return undefined;
  return params.map(param => ({
    ...param,
    ...(param.enum ? { enum: [...param.enum] } : {}),
  }));
}

export function getAmrSpatialOperationRequirement(
  modelId: unknown,
  operation: unknown,
): AmrSpatialOperationRequirement | undefined {
  if (typeof modelId !== 'string' || typeof operation !== 'string') return undefined;
  const reqs = defaultAmrRegistry.getSpatialFallback(modelId)?.operationRequirements;
  if (!reqs || !Object.hasOwn(reqs, operation)) return undefined;
  return reqs[operation];
}

// ── 5. Pure Missing-Field Patch Helper (delegated to @opendesignai/media-sdk) ─

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Fill missing spatial fallback fields (`operations`, `limits.max_prompt_length`,
 * `limits.motion_max_prompt_length`) via `@opendesignai/media-sdk` without ever
 * overriding well-formed or explicit server values.
 */
export function applyAmrSpatialRowPatch(rawRow: unknown): unknown {
  if (!isRecord(rawRow) || typeof rawRow.model !== 'string' || typeof rawRow.kind !== 'string') {
    return rawRow;
  }
  const patched = defaultAmrRegistry.patchCatalogModel(rawRow as MediaCatalogModel);
  // Keep rawRow shape unchanged (without injecting `display_name` when rawRow omitted it and no spatial fields changed)
  if (
    patched === rawRow ||
    (patched.operations === rawRow.operations && patched.limits === rawRow.limits)
  ) {
    return rawRow;
  }
  const { display_name: patchedDisplay, ...rest } = patched;
  return {
    ...rest,
    ...(rawRow.display_name !== undefined ? { display_name: rawRow.display_name } : {}),
    ...(patchedDisplay && rawRow.display_name !== undefined ? {} : {}),
  };
}
