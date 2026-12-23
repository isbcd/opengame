import type { Model } from '../../../shared/gateway';
import type { SignupGrantModel } from '../../../shared/signup-grant';
import { compatibleImageResolutions, generationOptions, supportsAutoVideoDuration, usesInputImageRatio, type GenerationImageInput } from '../../../shared/generation-options';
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
    if (field.kind === 'choice') {
      const validChoice = Boolean(field.choices?.some(choice => choice.value === candidate))
        || (field.key === 'duration' && candidate === -1 && supportsAutoVideoDuration(model))
        || Boolean(field.allowCustom && typeof candidate === 'string' && candidate.trim());
      if (!validChoice) continue;
      const requires = field.choices?.find(choice => choice.value === candidate)?.requires;
      if (requires && Object.entries(requires).some(([reqKey, reqVal]) => (parameters[reqKey] ?? resolved[reqKey]) !== reqVal)) continue;
    } else if (field.kind === 'number') {
      const validNumber = (field.key === 'duration' && candidate === -1 && supportsAutoVideoDuration(model))
        || (typeof candidate === 'number' && Number.isFinite(candidate)
          && (field.step !== 1 || Number.isInteger(candidate))
          && (field.min === undefined || candidate >= field.min)
          && (field.max === undefined || candidate <= field.max));
      if (!validNumber) continue;
    } else if (field.kind === 'boolean') {
      if (typeof candidate !== 'boolean') continue;
    } else if (field.kind === 'text') {
      if (typeof candidate !== 'string' || !candidate.trim()) continue;
    }
    parameters[field.key] = candidate;
  }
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
