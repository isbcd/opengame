/**
 * OpenGame Studio bridge to `@powerformer-internal/media-sdk/browser` and `@powerformer-internal/media-sdk/react`.
 *
 * Connects Studio React components to the mounted `/motion-api/media-sdk` BFF handler
 * for Schema-First catalog inspection, pre-flight credit estimation, and unified
 * error/UI-action classification.
 */

import { useMemo } from 'react';
import {
  createMediaFrontendClient,
  type MediaFrontendClient,
  type MediaFrontendEstimateRequest,
  type MediaFrontendEstimateResponse,
} from '@powerformer-internal/media-sdk/browser';
import { useMediaEstimate } from '@powerformer-internal/media-sdk/react';
import type { Model } from '../../../shared/gateway';
import { generationOptions } from '../../../shared/generation-options';
import { isOpenDesignProvider } from './imageMenuModels';

export const OPENGAME_MEDIA_SDK_BASE_URL = '/motion-api/media-sdk';

let sharedClient: MediaFrontendClient | undefined;

export function getOpenGameMediaSdkClient(): MediaFrontendClient {
  sharedClient ??= createMediaFrontendClient({
    endpoint: OPENGAME_MEDIA_SDK_BASE_URL,
  });
  return sharedClient;
}

export function buildOpenGameEstimateRequest(input: {
  readonly model?: Model;
  readonly parameters?: Record<string, unknown>;
  readonly prompt?: string;
  readonly referenceCount?: number;
}): MediaFrontendEstimateRequest | null {
  const { model, parameters, prompt, referenceCount } = input;
  if (!model || !isOpenDesignProvider(model.provider)) return null;
  const bareModel = model.modelId?.trim();
  if (!bareModel) return null;

  const rawParams = parameters ?? {};
  // Fill SDK-normalized model defaults (e.g. video resolution/ratio/duration) so initial page-load
  // estimates match displayed UI defaults without ever throwing on partial/in-progress user drafts.
  const params: Record<string, unknown> = { ...rawParams };
  const schema = generationOptions(model, Boolean(referenceCount && referenceCount > 0));
  for (const field of schema?.fields ?? []) {
    if (field.key === 'size' && (params.aspect_ratio !== undefined || params.ratio !== undefined || params.resolution !== undefined)) {
      continue;
    }
    if (params[field.key] === undefined && field.default !== undefined) {
      params[field.key] = field.default;
    }
  }
  const resolution = typeof params.resolution === 'string' && params.resolution.trim()
    ? params.resolution.trim()
    : undefined;
  const size = typeof params.size === 'string' && params.size.trim()
    ? params.size.trim()
    : undefined;
  const ratio = typeof params.ratio === 'string' && params.ratio.trim()
    ? params.ratio.trim()
    : typeof params.aspect_ratio === 'string' && params.aspect_ratio.trim()
      ? params.aspect_ratio.trim()
      : undefined;
  const quality = typeof params.quality === 'string' && params.quality.trim()
    ? params.quality.trim()
    : undefined;
  const duration = typeof params.duration === 'number' && Number.isFinite(params.duration) && params.duration > 0
    ? params.duration
    : typeof params.duration_seconds === 'number' && Number.isFinite(params.duration_seconds) && params.duration_seconds > 0
      ? params.duration_seconds
      : undefined;
  const audioDurationMillis = typeof params.music_length_ms === 'number' && Number.isFinite(params.music_length_ms) && params.music_length_ms > 0
    ? Math.round(params.music_length_ms)
    : model.modality === 'audio' && duration !== undefined
      ? Math.round(duration * 1000)
      : undefined;
  const audio = typeof params.generate_audio === 'boolean'
    ? (params.generate_audio ? 'on' : 'off')
    : typeof params.audio === 'string' && params.audio.trim()
      ? params.audio.trim()
      : undefined;
  const inputCharacters = model.modality === 'audio' && model.mode === 'text-to-speech' && typeof prompt === 'string' && prompt.trim().length > 0
    ? prompt.trim().length
    : undefined;
  // AMR's pricing estimator rejects speech without inputCharacters and music/sfx without audioDurationMillis.
  if (model.modality === 'audio') {
    if (model.mode === 'text-to-speech' && !inputCharacters) return null;
    if (model.mode !== 'text-to-speech' && !audioDurationMillis) return null;
  }
  const operation: 'generations' | 'edits' | undefined =
    model.modality === 'image' && referenceCount && referenceCount > 0 ? 'edits' : undefined;
  const webSearch = typeof params.web_search === 'boolean' ? params.web_search : undefined;
  const highThinking = typeof params.high_thinking === 'boolean' ? params.high_thinking : undefined;

  return {
    model: bareModel,
    ...(operation ? { operation } : {}),
    ...(size ? { size } : {}),
    ...(resolution ? { resolution } : {}),
    ...(ratio ? { ratio } : {}),
    ...(quality ? { quality } : {}),
    ...(model.modality === 'video' && duration !== undefined ? { duration } : {}),
    ...(referenceCount && referenceCount > 0 ? { inputImages: referenceCount } : {}),
    ...(audio ? { audio } : {}),
    ...(webSearch !== undefined ? { webSearch } : {}),
    ...(highThinking !== undefined ? { highThinking } : {}),
    ...(inputCharacters ? { inputCharacters } : {}),
    ...(audioDurationMillis ? { audioDurationMillis } : {}),
  };
}

export function formatEstimatedCreditsBadge(estimate: MediaFrontendEstimateResponse | null, multiplier = 1): string | undefined {
  if (!estimate || !Number.isFinite(estimate.credits) || estimate.credits <= 0) return undefined;
  const total = Math.round(estimate.credits * Math.max(1, multiplier) * 100) / 100;
  const prefix = estimate.isEstimate && !estimate.exact ? '~' : '';
  return `${prefix}${total}`;
}

export function useOpenGameMediaEstimate(input: {
  /**
   * Callers must explicitly enable pre-flight credit estimation only when running against
   * a Cloud BFF that mounts `/motion-api/media-sdk/estimate` and when an estimate UI is visible.
   */
  readonly enabled: boolean;
  readonly model?: Model;
  readonly parameters?: Record<string, unknown>;
  readonly prompt?: string;
  readonly referenceCount?: number;
  readonly client?: MediaFrontendClient;
}) {
  const request = useMemo(
    () => buildOpenGameEstimateRequest({
      model: input.model,
      parameters: input.parameters,
      prompt: input.prompt,
      referenceCount: input.referenceCount,
    }),
    [input.model, input.parameters, input.prompt, input.referenceCount],
  );
  const enabled = Boolean(input.enabled && request);
  const client = input.client ?? getOpenGameMediaSdkClient();
  return useMediaEstimate({
    client,
    request,
    enabled,
    debounceMs: 180,
  });
}
