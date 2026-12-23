import type { Model } from '../../../shared/gateway';
import type { SignupGrantModel } from '../../../shared/signup-grant';
import { compatibleImageResolutions, generationOptions, resolveGenerationParameters, supportsAutoVideoDuration, usesInputImageRatio, type GenerationImageInput, type GenerationOption } from '../../../shared/generation-options';
import { isOpenDesignProvider } from './imageMenuModels';

export function defaultProfileResolution(allowed: string[], preferred: unknown) {
  return typeof preferred === 'string' && allowed.includes(preferred) ? preferred : allowed[0];
}

/** Fill the visible output profile before validation. Explicit output and size use separate provider contracts. */
export function applyImageProfileDefaults(model: Model, parameters: Record<string, unknown>, hasInputImage: boolean) {
  if (model.modality !== 'image' || !['opendesign', 'account'].includes(model.provider)) return;
  const effective = { ...model.defaults, ...parameters };
  if (effective.output !== undefined || effective.size !== undefined) return;
  const isEdit = hasInputImage || (Array.isArray(effective.images) && effective.images.length > 0);
  const fields = ((isEdit ? generationOptions(model, true) : undefined) ?? model.generationOptions ?? generationOptions(model))?.fields;
  const ratioField = fields?.find(field => field.key === 'aspect_ratio');
  const resolutionField = fields?.find(field => field.key === 'resolution');
  if (!ratioField || !resolutionField) return;
  const ratio = effective.aspect_ratio ?? ratioField.default;
  const allowed = compatibleImageResolutions(model, ratio, isEdit);
  // A resolution-only JSON request may target a different ratio. Let the catalogue resolve that pair.
  if (parameters.aspect_ratio === undefined && typeof parameters.resolution === 'string' && allowed && !allowed.includes(parameters.resolution)) return;
  if (ratio !== undefined) parameters.aspect_ratio = ratio;
  const preferredResolution = effective.resolution ?? resolutionField.default;
  const resolution = allowed ? defaultProfileResolution(allowed, preferredResolution) : preferredResolution;
  if (resolution !== undefined) parameters.resolution ??= resolution;
}

export function isValidVideoOptionValue(model: Model, field: GenerationOption, candidate: unknown): boolean {
  if (field.key === 'duration' && candidate === -1 && supportsAutoVideoDuration(model)) return true;
  if (field.kind === 'choice') {
    return Boolean(field.choices?.some(choice => choice.value === candidate))
      || Boolean(field.allowCustom && typeof candidate === 'string' && candidate.trim());
  }
  if (field.kind === 'number') {
    return typeof candidate === 'number' && Number.isFinite(candidate)
      && (field.step !== 1 || Number.isInteger(candidate))
      && (field.min === undefined || candidate >= field.min)
      && (field.max === undefined || candidate <= field.max);
  }
  if (field.kind === 'boolean') return typeof candidate === 'boolean';
  if (field.kind === 'text') return typeof candidate === 'string' && Boolean(candidate.trim());
  return false;
}

/**
 * Fill displayed video parameter defaults (WYSIWYS) so untouched controls submit the exact
 * valid values rendered in Video Studio without overriding explicit overrides, saved valid
 * model defaults, first-frame ratio suppression, or reference-video auto duration (-1).
 */
export function applyVideoDisplayedDefaults(
  model: Model,
  parameters: Record<string, unknown>,
  resolved: Record<string, unknown>,
  input: GenerationImageInput,
) {
  if (model.modality !== 'video') return;
  const fields = (model.generationOptions ?? generationOptions(model, false))?.fields;
  if (!fields?.length) return;
  const suppressRatio = usesInputImageRatio(model, input, parameters);
  const constraints = Object.assign(
    {},
    ...fields.map(field => field.choices?.find(choice => choice.value === (parameters[field.key] ?? resolved[field.key]))?.requires),
  ) as Record<string, string | number>;
  for (const field of fields) {
    if (field.key === 'seed' || field.presentation === 'count') continue;
    if (suppressRatio && field.key === 'ratio') continue;
    if (parameters[field.key] !== undefined) continue;
    const candidate = resolved[field.key] ?? field.default;
    if (candidate === undefined) continue;
    if (constraints[field.key] !== undefined && constraints[field.key] !== candidate) continue;
    if (!isValidVideoOptionValue(model, field, candidate)) continue;
    if (field.kind === 'choice') {
      const requires = field.choices?.find(choice => choice.value === candidate)?.requires;
      if (requires && Object.entries(requires).some(([reqKey, reqVal]) => (parameters[reqKey] ?? resolved[reqKey]) !== reqVal)) continue;
    }
    parameters[field.key] = candidate;
  }
}

/** Hydrate a possibly stripped persisted job model with live catalog capabilities/defaults when available. */
export function hydrateModelForDefaults(model: Model, catalogModels?: readonly Model[]): Model {
  const live = catalogModels?.find(entry => entry.id === model.id);
  if (!live) return model;
  return {
    ...live,
    ...model,
    nativeOptions: model.nativeOptions ?? live.nativeOptions,
    generationOptions: model.generationOptions ?? live.generationOptions,
    defaults: model.defaults ?? live.defaults,
  };
}

/**
 * Resolve a video submission's parameters by preserving all explicit parameters and valid saved
 * model defaults, then filling any missing displayed defaults (WYSIWYS) without overriding
 * first-frame ratio suppression or explicit auto duration (-1).
 */
export function resolveVideoSubmissionParameters(
  model: Model | undefined,
  parameters: Record<string, unknown> | undefined,
  input: GenerationImageInput = false,
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...parameters };
  if (!model || model.modality !== 'video') return next;
  let resolved: Record<string, unknown>;
  try {
    resolved = resolveGenerationParameters(model, next, input);
  } catch {
    // fail-open: preserve explicit parameters so downstream validation surfaces the exact error
    return next;
  }
  applyVideoDisplayedDefaults(model, next, resolved, input);
  return next;
}

export function studioDefaultValues(model?: Model, currentGrantModel?: SignupGrantModel): Record<string, unknown> | undefined {
  if (currentGrantModel?.parameters) {
    const defaults = Object.fromEntries(Object.entries(currentGrantModel.parameters).map(([key, rule]) => [key, rule.defaultValue]));
    const resolution = model?.generationOptions?.fields.find(field => field.key === 'resolution');
    if (defaults.size && resolution) {
      const { size, ...rest } = defaults;
      const choice = resolution.choices?.find(option => String(option.value).toLowerCase() === size.toLowerCase());
      return { ...rest, resolution: choice?.value ?? size };
    }
    return defaults;
  }
  if (!model || model.defaults?.quality !== undefined || !isOpenDesignProvider(model.provider) || !model.modelId.startsWith('gpt-image-2.6-')) return undefined;
  const qualityField = model.generationOptions?.fields.find(field => field.key === 'quality');
  return qualityField?.choices?.some(choice => choice.value === 'medium') ? { quality: 'medium' } : undefined;
}
