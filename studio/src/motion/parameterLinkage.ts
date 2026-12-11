/**
 * Shared Studio parameter linkage helpers backed directly by `@powerformer-internal/media-sdk/capabilities`
 * (Vite-bundled into Studio static assets, keeping `shared/` free of internal private package imports).
 *
 * Single source of truth for parameter updates across:
 *   - `GenerationParameters.tsx` (AssetComposer / Image & Video Studios)
 *   - `SoundParameters.tsx` (Sound Studio)
 *   - `super-agent/modelParams.ts` (Super Agent & ModelParameterPills)
 */

import {
  compatibleImageResolutions as sdkCompatibleImageResolutions,
  normalizeMediaModel,
  type NormalizedMediaModel,
} from '@powerformer-internal/media-sdk/capabilities';
import type { MediaModelKind } from '@powerformer-internal/media-sdk/types';
import { isSfxModel, isSpeechModel } from '../../../shared/audio-kind';
import type { Model } from '../../../shared/gateway';
import {
  compatibleImageResolutions,
  type GenerationOption,
} from '../../../shared/generation-options';
import { isOpenDesignProvider } from './imageMenuModels';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

function amrKindForModel(model: Model): MediaModelKind {
  if (model.modality === 'image') return 'image';
  if (model.modality === 'video') return 'video';
  if (model.modality === 'audio') {
    if (isSpeechModel(model)) return 'audio_speech';
    if (isSfxModel(model)) return 'audio_sound_effects';
    return 'audio_music';
  }
  return model.modality;
}

/**
 * Normalize an OpenDesign Cloud/account `Model` through `@powerformer-internal/media-sdk/capabilities`
 * using live `model.nativeOptions` (`snapshot: false` avoids bleeding unrequested baked-in fields).
 */
export function normalizeStudioOpenDesignModel(model: Model): NormalizedMediaModel | undefined {
  if (!isOpenDesignProvider(model.provider)) return undefined;
  return normalizeMediaModel(
    {
      model: model.modelId,
      kind: amrKindForModel(model),
      enabled: true,
      capabilities: isRecord(model.nativeOptions) ? model.nativeOptions : {},
    },
    { snapshot: false },
  );
}

export type ApplyGenerationOptionChangeOptions = {
  readonly hasInputImage?: boolean;
  /** Optional fallback ratio when the user clears `aspect_ratio` to Auto/default. */
  readonly fallbackAspectRatio?: unknown;
  /** Treat empty string `''` the same as `undefined` (clearing the override). */
  readonly treatEmptyStringAsUnset?: boolean;
};

/**
 * Apply a single parameter change cleanly:
 *   - Sets or clears `field.key`
 *   - Applies any `choice.requires` constraints (e.g. Seedance 2.0 4k -> ratio 16:9)
 *   - Reconciles OpenDesign image `aspect_ratio <-> resolution` compatibility via
 *     `@powerformer-internal/media-sdk/capabilities` so incompatible pairs are never retained
 */
export function applyGenerationOptionChange(
  model: Model | undefined,
  currentValues: Record<string, unknown>,
  field: GenerationOption,
  nextValue: unknown,
  options: ApplyGenerationOptionChangeOptions = {},
): Record<string, unknown> {
  const { hasInputImage = false, fallbackAspectRatio, treatEmptyStringAsUnset = false } = options;
  const values: Record<string, unknown> = { ...currentValues };
  const isUnset = nextValue === undefined || (treatEmptyStringAsUnset && nextValue === '');

  if (isUnset) {
    delete values[field.key];
  } else {
    values[field.key] = nextValue;
    const chosen = field.choices?.find(choice => choice.value === nextValue);
    if (chosen?.requires) {
      Object.assign(values, chosen.requires);
    }
  }

  if (model && field.key === 'aspect_ratio') {
    const effectiveRatio = isUnset
      ? (fallbackAspectRatio ?? model.defaults?.aspect_ratio)
      : nextValue;
    const normalized = normalizeStudioOpenDesignModel(model);
    const sdkAllowed = normalized && typeof effectiveRatio === 'string' && effectiveRatio.trim()
      ? sdkCompatibleImageResolutions(
          normalized,
          effectiveRatio.trim(),
          hasInputImage ? 'edit' : 'generate',
        )
      : undefined;
    const allowed = sdkAllowed && sdkAllowed.length > 0
      ? sdkAllowed
      : compatibleImageResolutions(model, effectiveRatio, hasInputImage);
    if (allowed && typeof values.resolution === 'string' && !allowed.includes(values.resolution)) {
      delete values.resolution;
    }
  }

  return values;
}

/**
 * Resolve the official max prompt length for a model, preferring live/SDK limits
 * (`model.limits?.max_prompt_length` -> `@powerformer-internal/media-sdk/capabilities`) before fallback.
 */
export function modelPromptMaxLength(model: Model | undefined, fallback: number): number {
  const liveLimit = (model as { limits?: { max_prompt_length?: number } } | undefined)?.limits?.max_prompt_length;
  if (typeof liveLimit === 'number' && Number.isFinite(liveLimit) && liveLimit > 0) {
    return liveLimit;
  }
  if (model) {
    const sdkLimit = normalizeStudioOpenDesignModel(model)?.inputs.maxPromptLength;
    if (typeof sdkLimit === 'number' && Number.isFinite(sdkLimit) && sdkLimit > 0) {
      return sdkLimit;
    }
  }
  return fallback;
}
