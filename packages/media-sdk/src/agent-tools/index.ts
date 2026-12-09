/**
 * `@opendesignai/media-sdk/agent-tools` — Light, runtime-neutral Agent / Pilot / Super Agent adapter.
 *
 * Provides three structured, agent-safe primitives:
 *   - `listModels(query?)`: discovers entitled models with compact parameter summaries while explicitly
 *     distinguishing `'ok'`, `'filter_empty'` (models entitled, filter too narrow), and `'no_entitlement'`.
 *   - `generate(request)`: unified 5-modality entry point (`image`, `video`, `audio`, `3d`, `world`) with
 *     optional Durable Delivery (`sink` + `stagingStore` + independent `deliveryTimeoutMs`). When delivery fails
 *     after remote generation succeeded, returns structured `{ status: 'delivery_failed', recoverable: true, taskId, ... }`
 *     instead of losing the paid `taskId` or retrying generation.
 *   - `recoverDelivery(request)`: idempotent recovery wrapper around `recoverDelivery()`.
 *
 * Zero `node:*` imports: safe for Cloud, Edge/Workers, Browser, Deno, Bun, and Node 20+.
 */

import {
  compactModelParameterSummary,
  type CompactModelParameterSummary,
  type NormalizedMediaModel,
} from '../capabilities/index.ts';
import type { MediaClient } from '../client.ts';
import {
  deliverRemoteOutput,
  extractRemoteTaskOutput,
  recoverDelivery as recoverDeliveryPrimitive,
  type DeliverySink,
  type RecoverDeliveryInput,
} from '../delivery.ts';
import { MediaSdkError, isMediaSdkError, type MediaErrorCategory } from '../errors.ts';
import type {
  AudioGenerationResult,
  AudioMusicRequest,
  AudioSoundEffectsRequest,
  AudioSpeechRequest,
  AuthProvider,
  DeliveryErrorSummary,
  DeliveryRecord,
  ImageEditRequest,
  ImageGenerateRequest,
  ImageGenerationResult,
  MediaAssetInput,
  MediaAttribution,
  MediaModality,
  MediaModelKind,
  MediaTaskResult,
  RemoteTaskOutput,
  RequestControlOptions,
  SpatialGenerateRequest,
  SpatialGenerationResult,
  StagingStore,
  VideoGenerateRequest,
  VideoGenerationResult,
} from '../types.ts';

export type MediaAgentToolsDefaults<TReceipt = unknown> = {
  readonly sink?: DeliverySink<TReceipt>;
  readonly stagingStore?: StagingStore<TReceipt>;
  readonly deliveryTimeoutMs?: number;
  readonly livePublicCatalog?: boolean;
  readonly scopeKey?: string;
  readonly workspaceId?: string;
  readonly plan?: string;
  readonly auth?: AuthProvider;
  readonly attribution?: MediaAttribution;
};

export type AgentListModelsQuery = {
  readonly modality?: MediaModality | readonly MediaModality[];
  readonly operation?: string;
  readonly capability?: string | readonly string[];
  readonly search?: string;
  readonly supportsReferenceImages?: boolean;
  readonly supportsTransparentBackground?: boolean;
  readonly supportsEdits?: boolean;
  readonly supportsAudio?: boolean;
  readonly livePublicCatalog?: boolean;
  readonly includeEditDiff?: boolean;
  readonly scopeKey?: string;
  readonly workspaceId?: string;
  readonly auth?: AuthProvider;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
};

export type AgentModelItem = {
  readonly model: string;
  readonly displayName: string;
  readonly modality: MediaModality;
  readonly kind: MediaModelKind;
  readonly description?: string;
  readonly capabilities: readonly string[];
  readonly operations: readonly string[];
  readonly inputs: {
    readonly acceptsImages: boolean;
    readonly maxImages: number;
    readonly acceptsVideos: boolean;
    readonly acceptsAudios: boolean;
    readonly supportsMask?: boolean;
    readonly supportsMarkup?: boolean;
  };
  readonly parameters?: CompactModelParameterSummary;
};

export type AgentListModelsOkResult = {
  readonly status: 'ok';
  readonly models: readonly AgentModelItem[];
  readonly totalEntitledCount: number;
  readonly availableModalities: readonly MediaModality[];
};

export type AgentListModelsFilterEmptyResult = {
  readonly status: 'filter_empty';
  readonly models: readonly [];
  readonly totalEntitledCount: number;
  readonly availableModalities: readonly MediaModality[];
  readonly appliedFilters: Readonly<Record<string, unknown>>;
  readonly hint: string;
};

export type AgentListModelsNoEntitlementResult = {
  readonly status: 'no_entitlement';
  readonly models: readonly [];
  readonly totalEntitledCount: 0;
  readonly reason: string;
  readonly errorCategory: 'auth_or_billing';
  readonly errorCode: string;
  readonly httpStatus?: number;
};

export type AgentListModelsResult =
  | AgentListModelsOkResult
  | AgentListModelsFilterEmptyResult
  | AgentListModelsNoEntitlementResult;

export type AgentDeliveryOverrides<TReceipt = unknown> = {
  readonly sink?: DeliverySink<TReceipt>;
  readonly stagingStore?: StagingStore<TReceipt>;
  readonly deliveryTimeoutMs?: number;
  readonly includeLastFrame?: boolean;
};

export type AgentImageGenerateRequest<TReceipt = unknown> = ImageGenerateRequest &
  AgentDeliveryOverrides<TReceipt> & {
    readonly modality: 'image';
    readonly operation?: 'generate' | 'generations' | 'edit' | 'edits';
    readonly images?: readonly MediaAssetInput[];
    readonly mask?: MediaAssetInput;
    readonly markup?: MediaAssetInput;
  };

export type AgentVideoGenerateRequest<TReceipt = unknown> = VideoGenerateRequest &
  AgentDeliveryOverrides<TReceipt> & {
    readonly modality: 'video';
  };

export type AgentAudioSpeechGenerateRequest<TReceipt = unknown> = AudioSpeechRequest &
  AgentDeliveryOverrides<TReceipt> & {
    readonly modality: 'audio';
    readonly operation: 'speech';
  };

export type AgentAudioMusicGenerateRequest<TReceipt = unknown> = AudioMusicRequest &
  AgentDeliveryOverrides<TReceipt> & {
    readonly modality: 'audio';
    readonly operation: 'music';
  };

export type AgentAudioSoundEffectsGenerateRequest<TReceipt = unknown> = AudioSoundEffectsRequest &
  AgentDeliveryOverrides<TReceipt> & {
    readonly modality: 'audio';
    readonly operation: 'sound_effects' | 'sfx';
  };

export type AgentSpatialGenerateRequest<TReceipt = unknown> = SpatialGenerateRequest &
  AgentDeliveryOverrides<TReceipt> & {
    readonly modality: '3d' | 'world';
  };

export type AgentGenerateRequest<TReceipt = unknown> =
  | AgentImageGenerateRequest<TReceipt>
  | AgentVideoGenerateRequest<TReceipt>
  | AgentAudioSpeechGenerateRequest<TReceipt>
  | AgentAudioMusicGenerateRequest<TReceipt>
  | AgentAudioSoundEffectsGenerateRequest<TReceipt>
  | AgentSpatialGenerateRequest<TReceipt>;

export type AgentGenerateDeliveredResult<TReceipt = unknown> = {
  readonly status: 'delivered';
  readonly taskId: string;
  readonly modality: MediaModality;
  readonly remoteOutput: RemoteTaskOutput;
  readonly receipts: readonly TReceipt[];
  readonly deliveryMs: number;
  readonly deliveryRecord: DeliveryRecord<TReceipt>;
  readonly result: MediaTaskResult;
};

export type AgentGenerateRemoteSucceededResult = {
  readonly status: 'remote_succeeded';
  readonly taskId: string;
  readonly modality: MediaModality;
  readonly remoteOutput: RemoteTaskOutput;
  readonly result: MediaTaskResult;
};

export type AgentDeliveryFailedResult<TReceipt = unknown> = {
  readonly status: 'delivery_failed';
  readonly recoverable: boolean;
  readonly taskId?: string;
  readonly modality?: MediaModality;
  readonly remoteOutput?: RemoteTaskOutput;
  readonly deliveryRecord?: DeliveryRecord<TReceipt>;
  readonly error: DeliveryErrorSummary;
};

export type AgentGenerateResult<TReceipt = unknown> =
  | AgentGenerateDeliveredResult<TReceipt>
  | AgentGenerateRemoteSucceededResult
  | AgentDeliveryFailedResult<TReceipt>;

export type AgentRecoverDeliveryRequestObject<TReceipt = unknown> = {
  readonly taskId?: string;
  readonly modality?: MediaModality;
  readonly model?: string;
  readonly includeLastFrame?: boolean;
  readonly record?: DeliveryRecord<TReceipt>;
  readonly remoteOutput?: RemoteTaskOutput;
  readonly sink?: DeliverySink<TReceipt>;
  readonly stagingStore?: StagingStore<TReceipt>;
  readonly deliveryTimeoutMs?: number;
  readonly force?: boolean;
  readonly waitIfIncomplete?: boolean;
  readonly remoteTimeoutMs?: number;
  readonly pollIntervalMs?: number;
  readonly signal?: AbortSignal;
  readonly auth?: AuthProvider;
  readonly workspaceId?: string;
  readonly scopeKey?: string;
  readonly onProgress?: RequestControlOptions['onProgress'];
};

export type AgentRecoverDeliveryRequest<TReceipt = unknown> =
  | string
  | DeliveryRecord<TReceipt>
  | RemoteTaskOutput
  | AgentRecoverDeliveryRequestObject<TReceipt>;

export type AgentRecoverDeliveredResult<TReceipt = unknown> = {
  readonly status: 'delivered';
  readonly taskId: string;
  readonly modality: MediaModality;
  readonly remoteOutput: RemoteTaskOutput;
  readonly receipts: readonly TReceipt[];
  readonly deliveryMs: number;
  readonly fromCache?: boolean;
  readonly deliveryRecord: DeliveryRecord<TReceipt>;
};

export type AgentRecoverDeliveryResult<TReceipt = unknown> =
  | AgentRecoverDeliveredResult<TReceipt>
  | AgentDeliveryFailedResult<TReceipt>;

function modelSupportsTransparentBackground(model: NormalizedMediaModel): boolean {
  const bgParam = model.image?.nativeParameters?.background;
  if (bgParam?.values?.some(v => v.toLowerCase() === 'transparent')) {
    return true;
  }
  if (
    model.fields.some(
      field =>
        field.key === 'background'
        && field.choices?.some(choice => String(choice.value).toLowerCase() === 'transparent'),
    )
  ) {
    return true;
  }
  return model.recommendedCapabilities.some(cap => cap.toLowerCase().includes('transparent'));
}

function modelSupportsReferenceImages(model: NormalizedMediaModel): boolean {
  return model.inputs.acceptsImages && model.inputs.maxImages > 0;
}

function modelOperations(model: NormalizedMediaModel): readonly string[] {
  if (model.spatial?.operations.length) {
    return [...model.spatial.operations];
  }
  if (model.modality === 'image') {
    return model.image?.supportsEdits ? ['generations', 'edits'] : ['generations'];
  }
  if (model.modality === 'audio') {
    const kind = model.audio?.audioKind;
    if (kind === 'sfx') return ['sound_effects'];
    return [kind ?? 'speech'];
  }
  if (model.modality === 'video') {
    const ops = ['generations'];
    if (model.video?.omniReferenceTaskTypes.length) {
      for (const t of model.video.omniReferenceTaskTypes) {
        if (!ops.includes(t)) ops.push(t);
      }
    }
    return ops;
  }
  return model.raw.operations ? [...model.raw.operations] : [];
}

function modelCapabilityTokens(model: NormalizedMediaModel): readonly string[] {
  const seen = new Set<string>();
  const ordered: string[] = [];
  const add = (token: string | undefined) => {
    if (!token) return;
    const trimmed = token.trim();
    if (!trimmed) return;
    const lower = trimmed.toLowerCase();
    if (seen.has(lower)) return;
    seen.add(lower);
    ordered.push(trimmed);
  };
  for (const cap of model.recommendedCapabilities) add(cap);
  if (model.image?.supportsEdits) add('edits');
  if (modelSupportsReferenceImages(model)) add('reference_images');
  if (modelSupportsTransparentBackground(model)) add('transparent_background');
  if (model.modality === 'video' && model.video && model.video.audioMode !== 'none') add('native_audio');
  if (model.audio?.audioKind) add(model.audio.audioKind === 'sfx' ? 'sound_effects' : model.audio.audioKind);
  if (model.spatial?.operations.length) {
    for (const op of model.spatial.operations) add(op);
  }
  return ordered;
}

function matchesOperation(model: NormalizedMediaModel, requestedOp: string): boolean {
  const target = requestedOp.trim().toLowerCase();
  if (!target) return true;
  const ops = modelOperations(model).map(op => op.toLowerCase());
  if (ops.includes(target)) return true;
  if (model.modality === 'image') {
    if (target === 'generate' || target === 'generations' || target === 'image_generations') return true;
    if (target === 'edit' || target === 'edits' || target === 'image_edits') {
      return Boolean(model.image?.supportsEdits);
    }
  }
  if (model.modality === 'audio') {
    if ((target === 'sfx' || target === 'sound_effects') && model.audio?.audioKind === 'sfx') return true;
  }
  if (model.modality === 'video' && (target === 'generate' || target === 'generations')) {
    return true;
  }
  return false;
}

function matchesCapability(model: NormalizedMediaModel, capabilities: string | readonly string[]): boolean {
  const required = (Array.isArray(capabilities) ? capabilities : [capabilities])
    .map(c => c.trim().toLowerCase())
    .filter(Boolean);
  if (!required.length) return true;
  const tokens = modelCapabilityTokens(model).map(t => t.toLowerCase());
  return required.every(req => tokens.some(tok => tok === req || tok.includes(req)));
}

function matchesSearch(model: NormalizedMediaModel, search: string): boolean {
  const needle = search.trim().toLowerCase();
  if (!needle) return true;
  const haystack = [
    model.model,
    model.displayName,
    model.modality,
    model.kind,
    model.description ?? '',
    model.llmDescription ?? '',
    ...model.recommendedCapabilities,
    ...modelOperations(model),
  ]
    .join(' ')
    .toLowerCase();
  return haystack.includes(needle);
}

function buildAppliedFilters(query: AgentListModelsQuery): Record<string, unknown> {
  const applied: Record<string, unknown> = {};
  if (query.modality !== undefined) applied.modality = query.modality;
  if (query.operation !== undefined) applied.operation = query.operation;
  if (query.capability !== undefined) applied.capability = query.capability;
  if (query.search !== undefined && query.search.trim()) applied.search = query.search.trim();
  if (query.supportsReferenceImages !== undefined) applied.supportsReferenceImages = query.supportsReferenceImages;
  if (query.supportsTransparentBackground !== undefined) {
    applied.supportsTransparentBackground = query.supportsTransparentBackground;
  }
  if (query.supportsEdits !== undefined) applied.supportsEdits = query.supportsEdits;
  if (query.supportsAudio !== undefined) applied.supportsAudio = query.supportsAudio;
  return applied;
}

function isEntitlementError(error: unknown): error is MediaSdkError {
  if (!isMediaSdkError(error)) return false;
  return (
    error.category === 'auth_or_billing'
    || error.code === 'tier_not_entitled'
    || error.code === 'media_tier_not_included'
    || error.status === 401
    || error.status === 402
    || error.status === 403
  );
}

function isPermanentDeliveryExpiry(err: MediaSdkError): boolean {
  return (
    err.status === 410
    || err.code === 'video_content_expired'
    || err.code === 'video_task_not_found'
    || err.code === 'content_expired'
  );
}

function toAgentDeliveryFailure<TReceipt>(
  err: MediaSdkError,
  fallbackTaskId?: string,
  fallbackModality?: MediaModality,
  fallbackRemoteOutput?: RemoteTaskOutput,
): AgentDeliveryFailedResult<TReceipt> {
  const remoteOutput = err.remoteOutput ?? fallbackRemoteOutput;
  const taskId = err.taskId ?? remoteOutput?.taskId ?? fallbackTaskId;
  const modality = remoteOutput?.modality ?? fallbackModality;
  const recoverable = !isPermanentDeliveryExpiry(err) && err.code !== 'staging_record_not_found';
  return {
    status: 'delivery_failed',
    recoverable,
    ...(taskId ? { taskId } : {}),
    ...(modality ? { modality } : {}),
    ...(remoteOutput ? { remoteOutput } : {}),
    ...(err.deliveryRecord ? { deliveryRecord: err.deliveryRecord as DeliveryRecord<TReceipt> } : {}),
    error: {
      code: err.code,
      category: err.category as MediaErrorCategory,
      message: err.message,
      retryable: err.retryable,
      ...(err.status !== undefined ? { status: err.status } : {}),
    },
  };
}

function isDeliveryRecordInput<TReceipt>(value: unknown): value is DeliveryRecord<TReceipt> {
  return (
    value !== null
    && typeof value === 'object'
    && 'state' in value
    && 'remoteOutput' in value
    && typeof (value as { state?: unknown }).state === 'string'
  );
}

function isRemoteTaskOutputInput(value: unknown): value is RemoteTaskOutput {
  return (
    value !== null
    && typeof value === 'object'
    && 'taskId' in value
    && 'modality' in value
    && 'artifacts' in value
    && Array.isArray((value as { artifacts?: unknown }).artifacts)
  );
}

/**
 * Create a light, runtime-neutral Agent / Pilot / Super Agent toolset bound to a `MediaClient`.
 */
export function createMediaAgentTools<TReceipt = unknown>(
  client: MediaClient,
  defaults: MediaAgentToolsDefaults<TReceipt> = {},
) {
  const listModels = async (query: AgentListModelsQuery = {}): Promise<AgentListModelsResult> => {
    let allEntitled: NormalizedMediaModel[];
    try {
      // Fetch full entitled catalog WITHOUT modality filtering so we can distinguish `no_entitlement` vs `filter_empty`.
      allEntitled = await client.models.listNormalized({
        livePublicCatalog: query.livePublicCatalog ?? defaults.livePublicCatalog,
        scopeKey: query.scopeKey ?? defaults.scopeKey,
        workspaceId: query.workspaceId ?? defaults.workspaceId,
        auth: query.auth ?? defaults.auth,
        signal: query.signal,
        timeoutMs: query.timeoutMs,
      });
    } catch (error) {
      if (isEntitlementError(error)) {
        return {
          status: 'no_entitlement',
          models: [],
          totalEntitledCount: 0,
          reason: error.message,
          errorCategory: 'auth_or_billing',
          errorCode: error.code,
          ...(error.status !== undefined ? { httpStatus: error.status } : {}),
        };
      }
      throw error;
    }

    if (allEntitled.length === 0) {
      return {
        status: 'no_entitlement',
        models: [],
        totalEntitledCount: 0,
        reason: 'No media models are entitled for the current account or workspace.',
        errorCategory: 'auth_or_billing',
        errorCode: 'no_entitled_models',
      };
    }

    const availableModalities = Array.from(new Set(allEntitled.map(m => m.modality))).sort();
    const modalityFilter = query.modality
      ? new Set(Array.isArray(query.modality) ? query.modality : [query.modality])
      : undefined;

    const filtered = allEntitled.filter(model => {
      if (modalityFilter && !modalityFilter.has(model.modality)) return false;
      if (query.operation !== undefined && !matchesOperation(model, query.operation)) return false;
      if (query.capability !== undefined && !matchesCapability(model, query.capability)) return false;
      if (query.search !== undefined && !matchesSearch(model, query.search)) return false;
      if (query.supportsReferenceImages !== undefined && modelSupportsReferenceImages(model) !== query.supportsReferenceImages) {
        return false;
      }
      if (
        query.supportsTransparentBackground !== undefined
        && modelSupportsTransparentBackground(model) !== query.supportsTransparentBackground
      ) {
        return false;
      }
      if (query.supportsEdits !== undefined && Boolean(model.image?.supportsEdits) !== query.supportsEdits) {
        return false;
      }
      if (query.supportsAudio !== undefined) {
        const hasAudio = model.modality === 'video' ? model.video?.audioMode !== 'none' : model.modality === 'audio';
        if (hasAudio !== query.supportsAudio) return false;
      }
      return true;
    });

    if (filtered.length === 0) {
      const appliedFilters = buildAppliedFilters(query);
      const filterKeys = Object.keys(appliedFilters);
      const filterDesc = filterKeys.length ? filterKeys.join(', ') : 'current filters';
      return {
        status: 'filter_empty',
        models: [],
        totalEntitledCount: allEntitled.length,
        availableModalities,
        appliedFilters,
        hint: `No entitled models matched ${filterDesc}. ${allEntitled.length} entitled model(s) are available across modalities: ${availableModalities.join(', ')}. Relax or broaden filters to see available models.`,
      };
    }

    const items: AgentModelItem[] = filtered.map(model => {
      const summary = compactModelParameterSummary(model, {
        ...(query.operation ? { operation: query.operation } : {}),
        includeEditDiff: query.includeEditDiff ?? (model.modality === 'image' && Boolean(model.image?.supportsEdits)),
      });
      return {
        model: model.model,
        displayName: model.displayName,
        modality: model.modality,
        kind: model.kind,
        ...(model.llmDescription || model.description
          ? { description: model.llmDescription ?? model.description }
          : {}),
        capabilities: modelCapabilityTokens(model),
        operations: modelOperations(model),
        inputs: {
          acceptsImages: model.inputs.acceptsImages,
          maxImages: model.inputs.maxImages,
          acceptsVideos: model.inputs.acceptsVideos,
          acceptsAudios: model.inputs.acceptsAudios,
          ...(model.inputs.supportsMask ? { supportsMask: true } : {}),
          ...(model.inputs.supportsMarkup ? { supportsMarkup: true } : {}),
        },
        ...(summary ? { parameters: summary } : {}),
      };
    });

    return {
      status: 'ok',
      models: items,
      totalEntitledCount: allEntitled.length,
      availableModalities,
    };
  };

  const generate = async <TCallReceipt = TReceipt>(
    request: AgentGenerateRequest<TCallReceipt>,
  ): Promise<AgentGenerateResult<TCallReceipt>> => {
    const mergedControls: RequestControlOptions = {
      ...(defaults.scopeKey ? { scopeKey: defaults.scopeKey } : {}),
      ...(defaults.workspaceId ? { workspaceId: defaults.workspaceId } : {}),
      ...(defaults.plan ? { plan: defaults.plan } : {}),
      ...(defaults.auth !== undefined ? { auth: defaults.auth } : {}),
      ...(defaults.attribution ? { attribution: defaults.attribution } : {}),
      ...request,
    };

    let result: ImageGenerationResult | VideoGenerationResult | AudioGenerationResult | SpatialGenerationResult;
    switch (request.modality) {
      case 'image': {
        const isEdit =
          request.operation === 'edit'
          || request.operation === 'edits'
          || Boolean(request.images && request.images.length > 0);
        if (isEdit) {
          const editReq: ImageEditRequest = {
            ...mergedControls,
            model: request.model,
            prompt: request.prompt,
            images: request.images ?? [],
            ...(request.mask !== undefined ? { mask: request.mask } : {}),
            ...(request.markup !== undefined ? { markup: request.markup } : {}),
            ...(request.output !== undefined ? { output: request.output } : {}),
            ...(request.aspectRatio !== undefined ? { aspectRatio: request.aspectRatio } : {}),
            ...(request.resolution !== undefined ? { resolution: request.resolution } : {}),
            ...(request.size !== undefined ? { size: request.size } : {}),
            ...(request.quality !== undefined ? { quality: request.quality } : {}),
            ...(request.parameters !== undefined ? { parameters: request.parameters } : {}),
          };
          result = await client.images.edit(editReq);
        } else {
          const genReq: ImageGenerateRequest = {
            ...mergedControls,
            model: request.model,
            prompt: request.prompt,
            ...(request.output !== undefined ? { output: request.output } : {}),
            ...(request.aspectRatio !== undefined ? { aspectRatio: request.aspectRatio } : {}),
            ...(request.resolution !== undefined ? { resolution: request.resolution } : {}),
            ...(request.size !== undefined ? { size: request.size } : {}),
            ...(request.quality !== undefined ? { quality: request.quality } : {}),
            ...(request.parameters !== undefined ? { parameters: request.parameters } : {}),
          };
          result = await client.images.generate(genReq);
        }
        break;
      }
      case 'video': {
        const vidReq: VideoGenerateRequest = {
          ...mergedControls,
          model: request.model,
          ...(request.prompt !== undefined ? { prompt: request.prompt } : {}),
          ...(request.images !== undefined ? { images: request.images } : {}),
          ...(request.videos !== undefined ? { videos: request.videos } : {}),
          ...(request.audios !== undefined ? { audios: request.audios } : {}),
          ...(request.omniReferenceTaskType !== undefined ? { omniReferenceTaskType: request.omniReferenceTaskType } : {}),
          ...(request.ratio !== undefined ? { ratio: request.ratio } : {}),
          ...(request.duration !== undefined ? { duration: request.duration } : {}),
          ...(request.resolution !== undefined ? { resolution: request.resolution } : {}),
          ...(request.generateAudio !== undefined ? { generateAudio: request.generateAudio } : {}),
          ...(request.watermark !== undefined ? { watermark: request.watermark } : {}),
          ...(request.outputFormat !== undefined ? { outputFormat: request.outputFormat } : {}),
          ...(request.returnLastFrame !== undefined ? { returnLastFrame: request.returnLastFrame } : {}),
          ...(request.parameters !== undefined ? { parameters: request.parameters } : {}),
        };
        result = await client.videos.generate(vidReq);
        break;
      }
      case 'audio': {
        if (request.operation === 'speech') {
          result = await client.audio.speech({
            ...mergedControls,
            model: request.model,
            voice: request.voice,
            text: request.text,
            ...(request.parameters !== undefined ? { parameters: request.parameters } : {}),
          });
        } else if (request.operation === 'music') {
          result = await client.audio.music({
            ...mergedControls,
            model: request.model,
            prompt: request.prompt,
            ...(request.durationSeconds !== undefined ? { durationSeconds: request.durationSeconds } : {}),
            ...(request.musicLengthMs !== undefined ? { musicLengthMs: request.musicLengthMs } : {}),
            ...(request.parameters !== undefined ? { parameters: request.parameters } : {}),
          });
        } else {
          result = await client.audio.soundEffects({
            ...mergedControls,
            model: request.model,
            text: request.text,
            ...(request.durationSeconds !== undefined ? { durationSeconds: request.durationSeconds } : {}),
            ...(request.loop !== undefined ? { loop: request.loop } : {}),
            ...(request.promptInfluence !== undefined ? { promptInfluence: request.promptInfluence } : {}),
            ...(request.parameters !== undefined ? { parameters: request.parameters } : {}),
          });
        }
        break;
      }
      case '3d': {
        result = await client.threeD.generate({
          ...mergedControls,
          model: request.model,
          operation: request.operation,
          ...(request.prompt !== undefined ? { prompt: request.prompt } : {}),
          ...(request.images !== undefined ? { images: request.images } : {}),
          ...(request.parameters !== undefined ? { parameters: request.parameters } : {}),
        });
        break;
      }
      case 'world': {
        result = await client.worlds.generate({
          ...mergedControls,
          model: request.model,
          operation: request.operation,
          ...(request.prompt !== undefined ? { prompt: request.prompt } : {}),
          ...(request.images !== undefined ? { images: request.images } : {}),
          ...(request.parameters !== undefined ? { parameters: request.parameters } : {}),
        });
        break;
      }
    }

    const remoteOutput = extractRemoteTaskOutput(result, {
      modality: request.modality,
      mediaApiBase: client.config.mediaApiBase,
      includeLastFrame:
        request.modality === 'video' ? (request.includeLastFrame ?? request.returnLastFrame) : undefined,
    });

    const effectiveSink = (request.sink ?? defaults.sink) as DeliverySink<TCallReceipt> | undefined;
    const effectiveStagingStore = (request.stagingStore ?? defaults.stagingStore) as
      | StagingStore<TCallReceipt>
      | undefined;
    const effectiveDeliveryTimeoutMs = request.deliveryTimeoutMs ?? defaults.deliveryTimeoutMs;

    if (!effectiveSink) {
      if (effectiveStagingStore) {
        const now = Date.now();
        const stagedRecord: DeliveryRecord<TCallReceipt> = {
          state: 'remote_succeeded',
          taskId: remoteOutput.taskId,
          modality: remoteOutput.modality,
          ...(remoteOutput.model ? { model: remoteOutput.model } : {}),
          remoteOutput,
          attempts: 0,
          createdAt: now,
          updatedAt: now,
        };
        try {
          await effectiveStagingStore.set(stagedRecord);
        } catch (stageErr) {
          throw new MediaSdkError(
            `Remote task ${remoteOutput.taskId} succeeded, but staging store persistence failed: ${
              stageErr instanceof Error ? stageErr.message : String(stageErr)
            }`,
            {
              code: 'staging_failed',
              source: 'delivery',
              category: 'delivery_failed',
              retryable: true,
              remoteTerminal: true,
              taskId: remoteOutput.taskId,
              requestId: remoteOutput.requestId,
              remoteOutput,
              deliveryRecord: stagedRecord,
              cause: stageErr,
            },
          );
        }
      }
      return {
        status: 'remote_succeeded',
        taskId: remoteOutput.taskId,
        modality: remoteOutput.modality,
        remoteOutput,
        result,
      };
    }

    try {
      const delivered = await deliverRemoteOutput<TCallReceipt>(client, remoteOutput, {
        sink: effectiveSink,
        stagingStore: effectiveStagingStore,
        deliveryTimeoutMs: effectiveDeliveryTimeoutMs,
        signal: request.signal,
        auth: mergedControls.auth,
        workspaceId: mergedControls.workspaceId,
        scopeKey: mergedControls.scopeKey,
        onProgress: request.onProgress,
      });
      return {
        status: 'delivered',
        taskId: delivered.taskId,
        modality: remoteOutput.modality,
        remoteOutput: delivered.remoteOutput,
        receipts: delivered.receipts,
        deliveryMs: delivered.deliveryMs,
        deliveryRecord: delivered.deliveryRecord,
        result,
      };
    } catch (error) {
      if (isMediaSdkError(error) && (error.source === 'delivery' || error.category === 'delivery_failed')) {
        return toAgentDeliveryFailure<TCallReceipt>(error, remoteOutput.taskId, remoteOutput.modality, remoteOutput);
      }
      throw error;
    }
  };

  const recoverDelivery = async <TCallReceipt = TReceipt>(
    request: AgentRecoverDeliveryRequest<TCallReceipt>,
  ): Promise<AgentRecoverDeliveryResult<TCallReceipt>> => {
    let input: RecoverDeliveryInput<TCallReceipt>;
    let overrides: AgentRecoverDeliveryRequestObject<TCallReceipt> = {};
    let fallbackTaskId: string | undefined;
    let fallbackModality: MediaModality | undefined;
    let fallbackRemoteOutput: RemoteTaskOutput | undefined;

    if (typeof request === 'string') {
      input = request;
      fallbackTaskId = request.trim() || undefined;
    } else if (isDeliveryRecordInput<TCallReceipt>(request)) {
      input = request;
      fallbackTaskId = request.taskId;
      fallbackModality = request.modality;
      fallbackRemoteOutput = request.remoteOutput;
    } else if (isRemoteTaskOutputInput(request)) {
      input = request;
      fallbackTaskId = request.taskId;
      fallbackModality = request.modality;
      fallbackRemoteOutput = request;
    } else {
      overrides = request;
      if (request.record) {
        input = request.record;
        fallbackTaskId = request.record.taskId;
        fallbackModality = request.record.modality;
        fallbackRemoteOutput = request.record.remoteOutput;
      } else if (request.remoteOutput) {
        input = request.remoteOutput;
        fallbackTaskId = request.remoteOutput.taskId;
        fallbackModality = request.remoteOutput.modality;
        fallbackRemoteOutput = request.remoteOutput;
      } else if (request.taskId && request.modality) {
        input = {
          taskId: request.taskId,
          modality: request.modality,
          model: request.model,
          includeLastFrame: request.includeLastFrame,
        };
        fallbackTaskId = request.taskId;
        fallbackModality = request.modality;
      } else if (request.taskId) {
        input = request.taskId;
        fallbackTaskId = request.taskId;
      } else {
        throw new MediaSdkError('recoverDelivery requires taskId, record, or remoteOutput', {
          code: 'invalid_request',
          source: 'local',
          invalidParam: 'taskId',
        });
      }
    }

    const effectiveSink = (overrides.sink ?? defaults.sink) as DeliverySink<TCallReceipt> | undefined;
    if (!effectiveSink) {
      throw new MediaSdkError('recoverDelivery requires a delivery sink (pass request.sink or defaults.sink)', {
        code: 'invalid_request',
        source: 'local',
        invalidParam: 'sink',
      });
    }
    const effectiveStagingStore = (overrides.stagingStore ?? defaults.stagingStore) as
      | StagingStore<TCallReceipt>
      | undefined;

    try {
      const delivered = await recoverDeliveryPrimitive<TCallReceipt>(client, input, {
        sink: effectiveSink,
        stagingStore: effectiveStagingStore,
        deliveryTimeoutMs: overrides.deliveryTimeoutMs ?? defaults.deliveryTimeoutMs,
        force: overrides.force,
        waitIfIncomplete: overrides.waitIfIncomplete,
        remoteTimeoutMs: overrides.remoteTimeoutMs,
        pollIntervalMs: overrides.pollIntervalMs,
        signal: overrides.signal,
        auth: overrides.auth ?? defaults.auth,
        workspaceId: overrides.workspaceId ?? defaults.workspaceId,
        scopeKey: overrides.scopeKey ?? defaults.scopeKey,
        onProgress: overrides.onProgress,
      });
      return {
        status: 'delivered',
        taskId: delivered.taskId,
        modality: delivered.remoteOutput.modality,
        remoteOutput: delivered.remoteOutput,
        receipts: delivered.receipts,
        deliveryMs: delivered.deliveryMs,
        ...(delivered.fromCache ? { fromCache: true } : {}),
        deliveryRecord: delivered.deliveryRecord,
      };
    } catch (error) {
      if (isMediaSdkError(error) && (error.source === 'delivery' || error.category === 'delivery_failed')) {
        return toAgentDeliveryFailure<TCallReceipt>(error, fallbackTaskId, fallbackModality, fallbackRemoteOutput);
      }
      throw error;
    }
  };

  return {
    listModels,
    generate,
    recoverDelivery,
  };
}

export type MediaAgentTools<TReceipt = unknown> = ReturnType<typeof createMediaAgentTools<TReceipt>>;
