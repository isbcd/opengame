/**
 * Framework-agnostic dynamic parameter form controller (`createMediaFormController`).
 *
 * Eliminates duplicated frontend model-linkage logic across web products (Banana, HappyWan,
 * OpenGame, OpenMotion, Studio):
 *   - Auto-selects valid models when catalog loads or a model is deprecated
 *   - Dynamically computes fields (`basicFields` vs `advancedFields`) from `NormalizedMediaModel`
 *   - Auto-reconciles cross-field constraints (`aspect_ratio` <-> `resolution` pair reset, video
 *     duration/resolution bounds, music seconds bounds, 3D/World operation switching)
 *   - Guards reference count caps and video `first_frame`/`last_frame` vs `reference` role conflicts
 *   - Emits canonical `MediaFrontendSubmitRequest` ready for `@opendesignai/media-sdk/server`
 *
 * Zero `node:*` imports, zero React dependency, `useSyncExternalStore`-compatible.
 */

import {
  compatibleImageResolutions,
  getModelFields,
  prepareModelParameters,
  validateModelParameters,
} from '../capabilities/normalize.ts';
import type {
  MediaParameterField,
  NormalizedMediaModel,
  ParameterValidationIssue,
  ParameterValidationResult,
} from '../capabilities/types.ts';
import { SUPPORTED_UPLOAD_MIME_TYPES } from '../media-type.ts';
import type {
  MediaFrontendEstimateRequest,
  MediaFrontendReferenceInput,
  MediaFrontendSubmitRequest,
} from '../protocol/index.ts';
import type { MediaModality, VideoImageRole } from '../types.ts';

export type MediaFormReference = {
  readonly id: string;
  readonly kind: 'image' | 'video' | 'audio';
  readonly role?: VideoImageRole;
  readonly file?: Blob | File | Uint8Array;
  readonly assetId?: string;
  readonly name?: string;
  readonly mimeType?: string;
  readonly size?: number;
};

export type MediaFormAutoAdjustment = {
  readonly field: string;
  readonly from: unknown;
  readonly to: unknown;
  readonly reason: string;
};

export type MediaFormReferenceConstraints = {
  readonly supportsImages: boolean;
  readonly maxImages: number;
  readonly supportsFirstFrame: boolean;
  readonly supportsLastFrame: boolean;
  readonly supportsMultiReference: boolean;
  readonly supportsVideos: boolean;
  readonly maxVideos: number;
  readonly supportsAudios: boolean;
  readonly maxAudios: number;
  readonly acceptedMimeTypes: readonly string[];
};

export type MediaFormState = {
  readonly modality: MediaModality;
  readonly models: readonly NormalizedMediaModel[];
  readonly selectedModelId: string | undefined;
  readonly selectedModel: NormalizedMediaModel | undefined;
  readonly prompt: string;
  readonly operation: string | undefined;
  readonly voice: string | undefined;
  readonly fields: readonly MediaParameterField[];
  readonly basicFields: readonly MediaParameterField[];
  readonly advancedFields: readonly MediaParameterField[];
  readonly values: Readonly<Record<string, unknown>>;
  readonly references: readonly MediaFormReference[];
  readonly referenceConstraints: MediaFormReferenceConstraints;
  /** True when the active video model locks aspect ratio to the attached input image (`firstFrameFollowsInputRatio`). */
  readonly inputImageRatioLocked: boolean;
  readonly autoAdjustments: readonly MediaFormAutoAdjustment[];
  readonly validation: ParameterValidationResult;
  readonly canSubmit: boolean;
};

export type MediaFormControllerOptions = {
  readonly modality: MediaModality;
  readonly models?: readonly NormalizedMediaModel[];
  readonly initialModel?: string;
  readonly initialPrompt?: string;
  readonly initialOperation?: string;
  readonly initialVoice?: string;
  readonly initialValues?: Record<string, unknown>;
  readonly initialReferences?: readonly MediaFormReference[];
};

export interface MediaFormController {
  getState(): MediaFormState;
  subscribe(listener: () => void): () => void;
  setModality(modality: MediaModality): void;
  setModels(models: readonly NormalizedMediaModel[]): void;
  setModel(modelId: string): void;
  setPrompt(prompt: string): void;
  setOperation(operation: string): void;
  setVoice(voice: string): void;
  setField(key: string, value: unknown): void;
  setFields(patch: Record<string, unknown>): void;
  setReferences(references: readonly MediaFormReference[]): void;
  addReference(reference: Omit<MediaFormReference, 'id'> & { readonly id?: string }): MediaFormReference;
  setReferenceRole(id: string, role: VideoImageRole | undefined): void;
  removeReference(id: string): void;
  clearReferences(): void;
  reset(): void;
  buildSubmitRequest(
    resolvedReferences?: readonly MediaFrontendReferenceInput[],
    options?: { readonly idempotencyKey?: string; readonly maskAssetId?: string },
  ): MediaFrontendSubmitRequest;
  buildEstimateRequest(): MediaFrontendEstimateRequest | null;
}

const DEFAULT_REF_CONSTRAINTS: MediaFormReferenceConstraints = {
  supportsImages: false,
  maxImages: 0,
  supportsFirstFrame: false,
  supportsLastFrame: false,
  supportsMultiReference: false,
  supportsVideos: false,
  maxVideos: 0,
  supportsAudios: false,
  maxAudios: 0,
  acceptedMimeTypes: SUPPORTED_UPLOAD_MIME_TYPES,
};

let refSeq = 0;
function nextRefId(): string {
  refSeq += 1;
  return `ref_${Date.now().toString(36)}_${refSeq}`;
}

function computeReferenceConstraints(
  model: NormalizedMediaModel | undefined,
): MediaFormReferenceConstraints {
  if (!model) return DEFAULT_REF_CONSTRAINTS;
  const inputs = model.inputs;
  if (model.modality === 'image') {
    const maxImages = model.image?.supportsEdits ? Math.max(model.image.maxInputImages, inputs.maxImages, 1) : 0;
    return {
      supportsImages: maxImages > 0,
      maxImages,
      supportsFirstFrame: false,
      supportsLastFrame: false,
      supportsMultiReference: maxImages > 1,
      supportsVideos: false,
      maxVideos: 0,
      supportsAudios: false,
      maxAudios: 0,
      acceptedMimeTypes: inputs.allowedMimeTypes ?? ['image/png', 'image/jpeg', 'image/webp'],
    };
  }
  if (model.modality === 'video') {
    const vid = model.video;
    const maxImages = inputs.maxImages ?? 0;
    const roles = inputs.imageRoles ?? [];
    const maxVideos = inputs.maxVideos ?? 0;
    const maxAudios = inputs.maxAudios ?? 0;
    const mimes: string[] = [];
    if (maxImages > 0) mimes.push('image/png', 'image/jpeg', 'image/webp');
    if (maxVideos > 0) mimes.push('video/mp4', 'video/quicktime');
    if (maxAudios > 0) mimes.push('audio/wav', 'audio/mpeg');
    return {
      supportsImages: maxImages > 0,
      maxImages,
      supportsFirstFrame: roles.includes('first_frame') || Boolean(vid?.firstFrameFollowsInputRatio),
      supportsLastFrame: roles.includes('last_frame'),
      supportsMultiReference: roles.includes('reference') || maxImages > 2,
      supportsVideos: maxVideos > 0,
      maxVideos,
      supportsAudios: maxAudios > 0,
      maxAudios,
      acceptedMimeTypes: inputs.allowedMimeTypes ?? (mimes.length > 0 ? mimes : SUPPORTED_UPLOAD_MIME_TYPES),
    };
  }
  if (model.modality === '3d' || model.modality === 'world') {
    const maxImages = inputs.maxImages ?? 0;
    return {
      supportsImages: maxImages > 0,
      maxImages,
      supportsFirstFrame: false,
      supportsLastFrame: false,
      supportsMultiReference: maxImages > 1,
      supportsVideos: false,
      maxVideos: 0,
      supportsAudios: false,
      maxAudios: 0,
      acceptedMimeTypes: inputs.allowedMimeTypes ?? ['image/png', 'image/jpeg', 'image/webp'],
    };
  }
  return DEFAULT_REF_CONSTRAINTS;
}

function imageProfilesForMode(model: NormalizedMediaModel, isEdit: boolean) {
  return isEdit && model.image?.profiles?.edits
    ? model.image.profiles.edits
    : model.image?.profiles?.generations;
}

function compatibleAspectRatiosForResolution(
  model: NormalizedMediaModel,
  resolution: string,
  isEdit: boolean,
): string[] {
  const env = imageProfilesForMode(model, isEdit);
  if (!env?.profiles.length) return [];
  const ratios: string[] = [];
  for (const p of env.profiles) {
    if (p.resolution === resolution && !ratios.includes(p.aspect_ratio)) {
      ratios.push(p.aspect_ratio);
    }
  }
  return ratios;
}

function allAspectRatiosForImage(model: NormalizedMediaModel, isEdit: boolean): string[] {
  const env = imageProfilesForMode(model, isEdit);
  if (!env?.profiles.length) return [];
  const ratios: string[] = [];
  for (const p of env.profiles) {
    if (!ratios.includes(p.aspect_ratio)) ratios.push(p.aspect_ratio);
  }
  return ratios;
}

function defaultOperationForModel(model: NormalizedMediaModel | undefined, hasImages: boolean): string | undefined {
  if (!model || (model.modality !== '3d' && model.modality !== 'world')) return undefined;
  const ops = model.spatial?.operations ?? [];
  if (ops.length === 0) return hasImages ? 'image_to_model' : 'text_to_model';
  if (hasImages && ops.includes('image_to_model')) return 'image_to_model';
  if (!hasImages && ops.includes('text_to_model')) return 'text_to_model';
  return ops[0];
}

function defaultVoiceForModel(model: NormalizedMediaModel | undefined): string | undefined {
  if (!model || model.modality !== 'audio' || model.audio?.audioKind !== 'speech') return undefined;
  return model.audio.defaultVoice ?? model.audio.voices?.[0]?.value;
}

export function createMediaFormController(options: MediaFormControllerOptions): MediaFormController {
  const listeners = new Set<() => void>();

  let modality: MediaModality = options.modality;
  let allModels: readonly NormalizedMediaModel[] = options.models ?? [];
  let selectedModelId: string | undefined = options.initialModel;
  let prompt = options.initialPrompt ?? '';
  let operation: string | undefined = options.initialOperation;
  let voice: string | undefined = options.initialVoice;
  let values: Record<string, unknown> = { ...(options.initialValues ?? {}) };
  let references: MediaFormReference[] = [...(options.initialReferences ?? [])];
  let autoAdjustments: MediaFormAutoAdjustment[] = [];

  const computeState = (changedKey?: string): MediaFormState => {
    const models = allModels.filter(m => m.modality === modality);
    const adjustments: MediaFormAutoAdjustment[] = [];

    let selectedModel = selectedModelId ? models.find(m => m.model === selectedModelId) : undefined;
    if (!selectedModel && models.length > 0) {
      if (selectedModelId) {
        adjustments.push({
          field: 'model',
          from: selectedModelId,
          to: models[0]!.model,
          reason: 'model_unavailable_reselected',
        });
      }
      selectedModel = models[0];
      selectedModelId = selectedModel?.model;
    } else if (!models.length) {
      selectedModel = undefined;
      selectedModelId = undefined;
    }

    const imageRefs = references.filter(r => r.kind === 'image');
    const isEdit = modality === 'image' && imageRefs.length > 0;
    const hasVideoInputImage = modality === 'video' && imageRefs.length > 0;
    const inputImageRatioLocked = Boolean(
      selectedModel?.modality === 'video' && hasVideoInputImage && selectedModel.video?.firstFrameFollowsInputRatio,
    );

    // Operation reconciliation for 3D/World
    if (selectedModel && (modality === '3d' || modality === 'world')) {
      const validOps = selectedModel.spatial?.operations ?? [];
      if (!operation || (validOps.length > 0 && !validOps.includes(operation))) {
        const nextOp = defaultOperationForModel(selectedModel, imageRefs.length > 0);
        if (operation && nextOp && operation !== nextOp) {
          adjustments.push({
            field: 'operation',
            from: operation,
            to: nextOp,
            reason: 'operation_reset_for_model',
          });
        }
        operation = nextOp;
      }
    } else {
      operation = undefined;
    }

    const referenceConstraints = computeReferenceConstraints(selectedModel);
    const mode = isEdit ? 'edit' : 'generate';

    let rawFields: MediaParameterField[] = selectedModel
      ? getModelFields(selectedModel, { mode, ...(operation ? { operation } : {}) })
      : [];

    // Hide aspect ratio controls when the active video model inherits ratio from the first-frame image
    if (inputImageRatioLocked) {
      rawFields = rawFields.filter(f => f.key !== 'ratio' && f.key !== 'aspect_ratio');
    }

    // Voice reconciliation for speech audio models (respects `allowCustom` & syncs with `values.voice`)
    if (selectedModel && modality === 'audio' && selectedModel.audio?.audioKind === 'speech') {
      const voices = selectedModel.audio.voices ?? [];
      const voiceField = rawFields.find(f => f.key === 'voice');
      const allowCustomVoice = Boolean(voiceField?.allowCustom);
      if (typeof values.voice === 'string' && values.voice.trim() && !voice) {
        voice = values.voice.trim();
      }
      if (!voice) {
        voice = defaultVoiceForModel(selectedModel);
      } else if (voices.length > 0 && !allowCustomVoice && !voices.some(v => v.value === voice)) {
        const nextVoice = defaultVoiceForModel(selectedModel) ?? voices[0]!.value;
        adjustments.push({
          field: 'voice',
          from: voice,
          to: nextVoice,
          reason: 'voice_reset_for_model',
        });
        voice = nextVoice;
      }
    } else if (modality !== 'audio') {
      voice = undefined;
    }

    // Reconcile field values against current model & cross-field constraints
    const nextValues: Record<string, unknown> = { ...values };
    if (selectedModel) {
      // 1. Image aspect_ratio <-> resolution bidirectional linkage (eliminates OPEND-5748)
      if (selectedModel.modality === 'image' && selectedModel.image) {
        const allRatios = allAspectRatiosForImage(selectedModel, isEdit);
        const curRatio = typeof nextValues.aspect_ratio === 'string' ? nextValues.aspect_ratio : undefined;
        const curRes = typeof nextValues.resolution === 'string' ? nextValues.resolution : undefined;
        const profileEnv = imageProfilesForMode(selectedModel, isEdit);

        if (changedKey === 'resolution' && curRes) {
          const validRatios = compatibleAspectRatiosForResolution(selectedModel, curRes, isEdit);
          if (validRatios.length > 0 && (!curRatio || !validRatios.includes(curRatio))) {
            const nextRatio = validRatios[0]!;
            if (curRatio !== nextRatio) {
              adjustments.push({
                field: 'aspect_ratio',
                from: curRatio,
                to: nextRatio,
                reason: 'incompatible_with_resolution',
              });
            }
            nextValues.aspect_ratio = nextRatio;
          }
        } else {
          // Ratio changed or model changed: ensure aspect_ratio is valid, then ensure resolution pairs with it
          let effectiveRatio = curRatio;
          if (allRatios.length > 0 && effectiveRatio && !allRatios.includes(effectiveRatio)) {
            const fallbackRatio = profileEnv?.default?.aspect_ratio ?? allRatios[0]!;
            adjustments.push({
              field: 'aspect_ratio',
              from: effectiveRatio,
              to: fallbackRatio,
              reason: 'unsupported_aspect_ratio_reset',
            });
            effectiveRatio = fallbackRatio;
            nextValues.aspect_ratio = fallbackRatio;
          }
          if (effectiveRatio) {
            const compatRes = compatibleImageResolutions(selectedModel, effectiveRatio, mode) ?? [];
            if (compatRes.length > 0 && (!curRes || !compatRes.includes(curRes))) {
              const nextRes = compatRes[0]!;
              if (curRes !== nextRes) {
                adjustments.push({
                  field: 'resolution',
                  from: curRes,
                  to: nextRes,
                  reason: 'incompatible_with_aspect_ratio',
                });
              }
              nextValues.resolution = nextRes;
            }
          }
        }
      }

      // 2. General choice & min/max reconciliation for every known field on the active model
      const allowedKeys = new Set(rawFields.map(f => f.key));
      for (const k of Object.keys(nextValues)) {
        if (!allowedKeys.has(k)) {
          delete nextValues[k];
        }
      }
      if (voice !== undefined && allowedKeys.has('voice')) {
        nextValues.voice = voice;
      }

      for (const field of rawFields) {
        const cur = nextValues[field.key];
        if (cur === undefined) {
          if (field.default !== undefined && field.tier === 'primary') {
            nextValues[field.key] = field.default;
          }
          continue;
        }
        if (field.choices && field.choices.length > 0) {
          const validValues = field.choices.map(c => c.value);
          const customAllowed = Boolean(field.allowCustom && typeof cur === 'string' && cur.trim().length > 0);
          if (!customAllowed && !validValues.includes(cur as string | number | boolean)) {
            const fallback =
              field.default !== undefined && validValues.includes(field.default)
                ? field.default
                : validValues[0];
            adjustments.push({
              field: field.key,
              from: cur,
              to: fallback,
              reason: 'unsupported_choice_reset',
            });
            nextValues[field.key] = fallback;
          }
        } else if ((field.type === 'integer' || field.type === 'number') && typeof cur === 'number') {
          let clamped = cur;
          if (field.min !== undefined && clamped < field.min) clamped = field.min;
          if (field.max !== undefined && clamped > field.max) clamped = field.max;
          if (field.type === 'integer') clamped = Math.round(clamped);
          if (clamped !== cur) {
            adjustments.push({
              field: field.key,
              from: cur,
              to: clamped,
              reason: 'clamped_to_model_bounds',
            });
            nextValues[field.key] = clamped;
          }
        }
      }

      // 3. Re-filter image resolution field choices dynamically for the active aspect_ratio
      if (selectedModel.modality === 'image' && typeof nextValues.aspect_ratio === 'string') {
        const compatRes = compatibleImageResolutions(selectedModel, nextValues.aspect_ratio, mode) ?? [];
        if (compatRes.length > 0) {
          rawFields = rawFields.map(f =>
            f.key === 'resolution'
              ? {
                  ...f,
                  choices: compatRes.map(r => ({ value: r, label: r })),
                }
              : f,
          );
        }
      }
    }

    values = nextValues;
    autoAdjustments = adjustments;

    // 4. Live validation (parameters + prompt + voice + references)
    const issues: ParameterValidationIssue[] = [];
    let preparedResult: ParameterValidationResult['prepared'] = { parameters: { ...nextValues }, warnings: [] };
    if (!selectedModel) {
      issues.push({
        key: 'model',
        code: 'unsupported_parameter',
        message: `No available ${modality} model is selected`,
      });
    } else {
      const checked = validateModelParameters(selectedModel, nextValues, {
        mode,
        operation,
        hasInputImage: isEdit || hasVideoInputImage,
        convertMusicDurationToMs: true,
        packImageOutput: true,
        topLevel: {
          ...(prompt.trim() ? { prompt: prompt.trim() } : {}),
          ...(imageRefs.length > 0 ? { image_asset_ids: imageRefs.map(r => r.assetId ?? r.id) } : {}),
        },
        checkTopLevel: modality === '3d' || modality === 'world',
      });
      preparedResult = checked.prepared;
      issues.push(...checked.issues);

      if (modality === 'image' && !prompt.trim()) {
        issues.push({ key: 'prompt', code: 'missing_required', message: 'Prompt is required for image generation' });
      }
      if (modality === 'audio') {
        if (!prompt.trim()) {
          issues.push({ key: 'prompt', code: 'missing_required', message: 'Text or prompt is required for audio generation' });
        }
        if (selectedModel.audio?.audioKind === 'speech' && !voice?.trim()) {
          issues.push({ key: 'voice', code: 'missing_required', message: 'Voice is required for speech synthesis' });
        }
      }
      if (modality === 'video' && !prompt.trim() && references.length === 0) {
        issues.push({
          key: 'prompt',
          code: 'missing_required',
          message: 'Provide a prompt or at least one reference asset for video generation',
        });
      }
      if (modality === '3d' || modality === 'world') {
        if (operation === 'text_to_model' && !prompt.trim() && !issues.some(i => i.key === 'prompt')) {
          issues.push({
            key: 'prompt',
            code: 'missing_required',
            message: 'Prompt is required for text_to_model',
          });
        }
        if (
          (operation === 'image_to_model' || operation === 'multiview_to_model') &&
          imageRefs.length === 0 &&
          !issues.some(i => i.key === 'image_asset_ids' || i.key === 'images' || i.key === 'references')
        ) {
          issues.push({
            key: 'references',
            code: 'missing_required',
            message: `At least one reference image is required for ${operation}`,
          });
        }
      }

      // Reference caps & OPEND-6612 role conflict validation
      if (imageRefs.length > referenceConstraints.maxImages) {
        issues.push({
          key: 'references',
          code: 'out_of_range',
          message: `At most ${referenceConstraints.maxImages} image reference(s) allowed for ${selectedModel.model}`,
        });
      }
      if (modality === 'video' && imageRefs.length > 0) {
        let firstCount = 0;
        let lastCount = 0;
        let hasRefOrUntagged = false;
        for (const img of imageRefs) {
          if (img.role === 'first_frame') firstCount += 1;
          else if (img.role === 'last_frame') lastCount += 1;
          else hasRefOrUntagged = true;
        }
        if (firstCount > 1 || lastCount > 1) {
          issues.push({
            key: 'references',
            code: 'invalid_combination',
            message: 'At most one first_frame and one last_frame image can be attached',
          });
        }
        if ((firstCount > 0 || lastCount > 0) && hasRefOrUntagged) {
          issues.push({
            key: 'references',
            code: 'invalid_combination',
            message: 'Cannot mix first_frame/last_frame roles with reference or untagged images',
          });
        }
      }
    }

    const validation: ParameterValidationResult = {
      ok: issues.length === 0,
      issues,
      prepared: preparedResult,
    };

    const basicFields = rawFields.filter(f => f.tier === 'primary');
    const advancedFields = rawFields.filter(f => f.tier !== 'primary');

    return {
      modality,
      models,
      selectedModelId,
      selectedModel,
      prompt,
      operation,
      voice,
      fields: rawFields,
      basicFields,
      advancedFields,
      values: { ...values },
      references: [...references],
      referenceConstraints,
      inputImageRatioLocked,
      autoAdjustments: [...autoAdjustments],
      validation,
      canSubmit: Boolean(selectedModel) && validation.ok,
    };
  };

  let state = computeState();

  const emit = (changedKey?: string) => {
    state = computeState(changedKey);
    for (const listener of listeners) {
      listener();
    }
  };

  return {
    getState: () => state,

    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    setModality(nextModality) {
      if (nextModality === modality) return;
      modality = nextModality;
      selectedModelId = undefined;
      operation = undefined;
      voice = undefined;
      values = {};
      references = [];
      emit('modality');
    },

    setModels(models) {
      allModels = [...models];
      emit('models');
    },

    setModel(modelId) {
      if (modelId === selectedModelId) return;
      selectedModelId = modelId;
      emit('model');
    },

    setPrompt(nextPrompt) {
      if (nextPrompt === prompt) return;
      prompt = nextPrompt;
      emit('prompt');
    },

    setOperation(nextOp) {
      if (nextOp === operation) return;
      operation = nextOp;
      emit('operation');
    },

    setVoice(nextVoice) {
      if (nextVoice === voice && values.voice === nextVoice) return;
      voice = nextVoice;
      if (nextVoice === undefined) {
        const copy = { ...values };
        delete copy.voice;
        values = copy;
      } else {
        values = { ...values, voice: nextVoice };
      }
      emit('voice');
    },

    setField(key, value) {
      if (key === 'voice') {
        const nextVoice = typeof value === 'string' && value.trim() ? value.trim() : undefined;
        voice = nextVoice;
      }
      if (value === undefined) {
        if (!(key in values)) return;
        const copy = { ...values };
        delete copy[key];
        values = copy;
      } else {
        if (values[key] === value) return;
        values = { ...values, [key]: value };
      }
      emit(key);
    },

    setFields(patch) {
      if ('voice' in patch) {
        const v = patch.voice;
        voice = typeof v === 'string' && v.trim() ? v.trim() : undefined;
      }
      values = { ...values, ...patch };
      emit();
    },

    setReferences(nextRefs) {
      references = [...nextRefs];
      emit('references');
    },

    addReference(ref) {
      const entry: MediaFormReference = {
        ...ref,
        id: ref.id ?? nextRefId(),
      };
      references = [...references, entry];
      emit('references');
      return entry;
    },

    setReferenceRole(id, role) {
      references = references.map(r => (r.id === id ? { ...r, ...(role ? { role } : { role: undefined }) } : r));
      emit('references');
    },

    removeReference(id) {
      const next = references.filter(r => r.id !== id);
      if (next.length === references.length) return;
      references = next;
      emit('references');
    },

    clearReferences() {
      if (references.length === 0) return;
      references = [];
      emit('references');
    },

    reset() {
      prompt = options.initialPrompt ?? '';
      values = { ...(options.initialValues ?? {}) };
      references = [];
      autoAdjustments = [];
      emit();
    },

    buildSubmitRequest(resolvedReferences, reqOpts) {
      if (!state.selectedModel) {
        throw new Error(`No ${state.modality} model selected`);
      }
      const refs: MediaFrontendReferenceInput[] =
        resolvedReferences
          ? [...resolvedReferences]
          : state.references
              .filter(r => Boolean(r.assetId))
              .map(r => ({
                assetId: r.assetId!,
                kind: r.kind,
                ...(r.role ? { role: r.role } : {}),
              }));
      const isEdit = state.modality === 'image' && (refs.length > 0 || state.references.length > 0);
      const hasVideoInputImage =
        state.modality === 'video' &&
        (refs.some(r => !r.kind || r.kind === 'image') || state.references.some(r => r.kind === 'image'));
      const prepared = prepareModelParameters(state.selectedModel, state.values, {
        mode: isEdit ? 'edit' : 'generate',
        operation: state.operation,
        hasInputImage: isEdit || hasVideoInputImage,
        convertMusicDurationToMs: true,
        packImageOutput: true,
      });
      const parameters: Record<string, unknown> = {
        ...prepared.parameters,
        ...(prepared.output ? { output: prepared.output } : {}),
      };
      if (state.modality === 'audio' && state.selectedModel.audio?.audioKind === 'speech') {
        delete parameters.voice;
      }
      return {
        modality: state.modality,
        model: state.selectedModel.model,
        ...(state.prompt.trim() ? { prompt: state.prompt.trim() } : {}),
        ...(state.operation ? { operation: state.operation } : {}),
        ...(state.voice ? { voice: state.voice } : {}),
        ...(state.selectedModel.audio?.audioKind ? { audioKind: state.selectedModel.audio.audioKind } : {}),
        ...(Object.keys(parameters).length > 0 ? { parameters } : {}),
        ...(refs.length > 0 ? { references: refs } : {}),
        ...(reqOpts?.maskAssetId ? { maskAssetId: reqOpts.maskAssetId } : {}),
        ...(reqOpts?.idempotencyKey ? { idempotencyKey: reqOpts.idempotencyKey } : {}),
      };
    },

    buildEstimateRequest() {
      if (!state.selectedModel) return null;
      const vals = state.values;
      const resolution =
        typeof vals.resolution === 'string' && vals.resolution.trim()
          ? vals.resolution.trim()
          : undefined;
      const size =
        typeof vals.size === 'string' && vals.size.trim()
          ? vals.size.trim()
          : undefined;
      const ratio =
        typeof vals.aspect_ratio === 'string' && vals.aspect_ratio.trim()
          ? vals.aspect_ratio.trim()
          : typeof vals.ratio === 'string' && vals.ratio.trim()
            ? vals.ratio.trim()
            : undefined;
      const rawDuration = vals.duration ?? vals.duration_seconds;
      const duration =
        typeof rawDuration === 'number' && Number.isFinite(rawDuration) && rawDuration > 0
          ? rawDuration
          : typeof rawDuration === 'string' && Number.isFinite(Number(rawDuration)) && Number(rawDuration) > 0
            ? Number(rawDuration)
            : undefined;
      const quality =
        typeof vals.quality === 'string' && vals.quality.trim()
          ? vals.quality.trim()
          : undefined;
      const mode: 'exact' | 'range' | undefined =
        vals.mode === 'exact' || vals.mode === 'range' ? vals.mode : undefined;
      const webSearch = typeof vals.web_search === 'boolean' ? vals.web_search : undefined;
      const highThinking = typeof vals.high_thinking === 'boolean' ? vals.high_thinking : undefined;
      const audio =
        typeof vals.generate_audio === 'boolean'
          ? (vals.generate_audio ? 'on' : 'off')
          : typeof vals.audio === 'string' && vals.audio.trim()
            ? vals.audio.trim()
            : undefined;
      const imageRefs = state.references.filter(r => !r.kind || r.kind === 'image').length;
      const hasVideoInput = state.references.some(r => r.kind === 'video');
      const isSpeechModel = state.modality === 'audio' && state.selectedModel.audio?.audioKind === 'speech';
      const isMusicOrSfx = state.modality === 'audio' && !isSpeechModel;
      const inputCharacters = isSpeechModel && state.prompt.trim() ? state.prompt.trim().length : undefined;
      const rawMusicMs =
        typeof vals.music_length_ms === 'number' && Number.isFinite(vals.music_length_ms) && vals.music_length_ms > 0
          ? Math.round(vals.music_length_ms)
          : undefined;
      const audioDurationMillis = isMusicOrSfx
        ? (rawMusicMs ?? (duration !== undefined ? Math.round(duration * 1000) : undefined))
        : undefined;
      // Avoid firing unpriceable audio requests before required speech text or music duration is set.
      if (isSpeechModel && !inputCharacters) return null;
      if (isMusicOrSfx && !audioDurationMillis) return null;
      const operation: 'generations' | 'edits' | undefined =
        state.modality === 'image' && imageRefs > 0 ? 'edits' : undefined;
      const taskOperation =
        (state.modality === '3d' || state.modality === 'world') && state.operation
          ? state.operation
          : undefined;
      return {
        model: state.selectedModel.model,
        ...(operation ? { operation } : {}),
        ...(taskOperation ? { taskOperation } : {}),
        ...(mode ? { mode } : {}),
        ...(size ? { size } : {}),
        ...(resolution ? { resolution } : {}),
        ...(ratio ? { ratio } : {}),
        ...(duration !== undefined && !isMusicOrSfx ? { duration } : {}),
        ...(imageRefs > 0 ? { inputImages: imageRefs } : {}),
        ...(hasVideoInput ? { hasVideoInput: true } : {}),
        ...(audio ? { audio } : {}),
        ...(quality ? { quality } : {}),
        ...(webSearch !== undefined ? { webSearch } : {}),
        ...(highThinking !== undefined ? { highThinking } : {}),
        ...(inputCharacters ? { inputCharacters } : {}),
        ...(audioDurationMillis ? { audioDurationMillis } : {}),
      };
    },
  };
}
