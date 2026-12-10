/**
 * Shared Studio parameter linkage helpers backed by `@powerformer-internal/media-sdk/capabilities`
 * and `shared/generation-options.ts`.
 *
 * Single source of truth for parameter updates across:
 *   - `GenerationParameters.tsx` (AssetComposer / Image & Video Studios)
 *   - `SoundParameters.tsx` (Sound Studio)
 *   - `super-agent/modelParams.ts` (Super Agent & ModelParameterPills)
 */

import type { Model } from '../../../shared/gateway';
import {
  compatibleImageResolutions,
  toNormalizedOpenDesignModel,
  type GenerationOption,
} from '../../../shared/generation-options';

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
    const allowed = compatibleImageResolutions(model, effectiveRatio, hasInputImage);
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
    const sdkLimit = toNormalizedOpenDesignModel(model)?.inputs.maxPromptLength;
    if (typeof sdkLimit === 'number' && Number.isFinite(sdkLimit) && sdkLimit > 0) {
      return sdkLimit;
    }
  }
  return fallback;
}
