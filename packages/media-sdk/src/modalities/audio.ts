/**
 * Audio modality client (`/api/v1/media/audio/speech`, `/audio/music`, `/audio/sound-effects`, `/audio/tasks/:taskId`).
 *
 * Preserves speech word/character alignment timestamps returned in `result`.
 */

import { MediaSdkError } from '../errors.ts';
import { resolveDeadlineAt, validateTaskId, type ResolvedClientContext } from '../http.ts';
import {
  pollTaskUntilTerminal,
  submitMediaTask,
  type InternalExecutionContext,
} from '../tasks.ts';
import type {
  AudioGenerationResult,
  AudioMusicRequest,
  AudioSoundEffectsRequest,
  AudioSpeechRequest,
  AudioTaskState,
  AuthProvider,
  DownloadedMedia,
  MediaDownloadOptions,
  RemoteMediaAsset,
  RequestControlOptions,
  TaskSubmissionReceipt,
} from '../types.ts';

function normalizeAudioTaskState(taskId: string, raw: Record<string, unknown>): AudioTaskState {
  const assets = Array.isArray(raw.assets)
    ? raw.assets.filter((item): item is RemoteMediaAsset => Boolean(item) && typeof item === 'object' && typeof (item as { url?: unknown }).url === 'string')
    : [];
  const rawErr = raw.error && typeof raw.error === 'object' && !Array.isArray(raw.error)
    ? (raw.error as Record<string, unknown>)
    : undefined;
  const result = raw.result && typeof raw.result === 'object' && !Array.isArray(raw.result)
    ? (raw.result as Record<string, unknown>)
    : undefined;
  return {
    taskId: typeof raw.task_id === 'string' && raw.task_id ? raw.task_id : taskId,
    status: typeof raw.status === 'string' ? raw.status : 'unknown',
    model: typeof raw.model === 'string' ? raw.model : '',
    ...(typeof raw.request_id === 'string' ? { requestId: raw.request_id } : {}),
    assets,
    ...(result ? { result } : {}),
    ...(rawErr
      ? {
          error: {
            ...(typeof rawErr.code === 'string' ? { code: rawErr.code } : {}),
            ...(typeof rawErr.message === 'string' ? { message: rawErr.message } : {}),
            ...(typeof rawErr.retryable === 'boolean' ? { retryable: rawErr.retryable } : {}),
          },
        }
      : {}),
    raw,
  };
}

export function createAudioNamespace(ctx: ResolvedClientContext) {
  const attachResultHelpers = (
    state: AudioTaskState,
    idempotencyKey?: string,
  ): AudioGenerationResult => ({
    ...state,
    ...(idempotencyKey ? { idempotencyKey } : {}),
    downloadAsset: async (index = 0, options: MediaDownloadOptions = {}): Promise<DownloadedMedia> => {
      const asset = state.assets[index];
      if (!asset?.url) {
        throw new MediaSdkError(`Audio task ${state.taskId} has no output asset at index ${index}`, {
          code: 'asset_not_found',
          source: 'download',
          taskId: state.taskId,
        });
      }
      return ctx.downloadBytes(asset.url, {
        authenticated: options.auth !== undefined,
        range: options.range,
        signal: options.signal,
        timeoutMs: options.timeoutMs,
        deadlineAt: options.deadlineAt,
        maxBytes: options.maxBytes,
        auth: options.auth,
        workspaceId: options.workspaceId,
        scopeKey: options.scopeKey,
        modality: 'audio',
        taskId: state.taskId,
        onProgress: options.onProgress,
      });
    },
  });

  const submitAudio = (
    operation: 'speech' | 'music' | 'sound_effects',
    endpoint: string,
    model: string,
    payload: Record<string, unknown>,
    controls: RequestControlOptions,
    execCtx?: InternalExecutionContext,
  ): Promise<TaskSubmissionReceipt> =>
    submitMediaTask(ctx, {
      modality: 'audio',
      model,
      endpoint,
      payload,
      keyPrefix: 'aud',
      operation,
      controls,
      execCtx,
    });

  const getTask = async (
    taskId: string,
    options: {
      readonly signal?: AbortSignal;
      readonly timeoutMs?: number;
      readonly deadlineAt?: number;
      readonly auth?: AuthProvider;
      readonly workspaceId?: string;
      readonly scopeKey?: string;
      readonly headers?: Record<string, string>;
      readonly maxResponseBytes?: number;
    } = {},
  ): Promise<AudioTaskState> => {
    const id = validateTaskId(taskId, 'audio taskId');
    const { data } = await ctx.apiJson<Record<string, unknown>>(
      `/audio/tasks/${encodeURIComponent(id)}`,
      {
        method: 'GET',
        headers: options.headers,
        signal: options.signal,
        timeoutMs: options.timeoutMs ?? ctx.timeouts.request,
        deadlineAt: options.deadlineAt,
        auth: options.auth,
        workspaceId: options.workspaceId,
        scopeKey: options.scopeKey,
        maxResponseBytes: options.maxResponseBytes,
      },
    );
    return normalizeAudioTaskState(id, data);
  };

  const wait = async (
    taskId: string,
    options: RequestControlOptions & {
      readonly model?: string;
      readonly idempotencyKey?: string;
      readonly operation?: string;
    } = {},
  ): Promise<AudioGenerationResult> => {
    const id = validateTaskId(taskId, 'audio taskId');
    const finalState = await pollTaskUntilTerminal(ctx, {
      modality: 'audio',
      model: options.model,
      taskId: id,
      pollIntervalMs: options.pollIntervalMs,
      timeoutMs: options.timeoutMs,
      deadlineAt: options.deadlineAt,
      signal: options.signal,
      onProgress: options.onProgress,
      fetchState: effectiveDeadline =>
        getTask(id, {
          signal: options.signal,
          deadlineAt: effectiveDeadline,
          auth: options.auth,
          workspaceId: options.workspaceId,
          scopeKey: options.scopeKey,
          headers: options.headers,
          maxResponseBytes: options.maxResponseBytes,
        }),
      getStatus: s => s.status,
      getError: s => s.error,
    });
    if (!finalState.assets.length) {
      throw new MediaSdkError(`Audio task ${id} succeeded without any output assets`, {
        code: 'empty_media_output',
        source: 'api',
        remoteTerminal: true,
        taskId: id,
      });
    }
    return attachResultHelpers(finalState, options.idempotencyKey);
  };

  const submitSpeechInternal = async (
    request: AudioSpeechRequest,
    execCtx?: InternalExecutionContext,
  ): Promise<TaskSubmissionReceipt> => {
    if (!request.model?.trim()) {
      throw new MediaSdkError('audio.speech requires a non-empty model', {
        code: 'invalid_request',
        source: 'local',
        invalidParam: 'model',
      });
    }
    if (!request.voice?.trim()) {
      throw new MediaSdkError('audio.speech requires a non-empty voice', {
        code: 'invalid_request',
        source: 'local',
        invalidParam: 'voice',
      });
    }
    if (!request.text?.trim()) {
      throw new MediaSdkError('audio.speech requires non-empty text', {
        code: 'invalid_request',
        source: 'local',
        invalidParam: 'text',
      });
    }
    return submitAudio(
      'speech',
      '/audio/speech',
      request.model.trim(),
      {
        model: request.model.trim(),
        voice: request.voice.trim(),
        parameters: {
          ...(request.parameters ?? {}),
          text: request.text,
        },
      },
      request,
      execCtx,
    );
  };

  const submitMusicInternal = async (
    request: AudioMusicRequest,
    execCtx?: InternalExecutionContext,
  ): Promise<TaskSubmissionReceipt> => {
    if (!request.model?.trim()) {
      throw new MediaSdkError('audio.music requires a non-empty model', {
        code: 'invalid_request',
        source: 'local',
        invalidParam: 'model',
      });
    }
    if (!request.prompt?.trim()) {
      throw new MediaSdkError('audio.music requires a non-empty prompt', {
        code: 'invalid_request',
        source: 'local',
        invalidParam: 'prompt',
      });
    }
    if (request.durationSeconds !== undefined && request.musicLengthMs !== undefined) {
      throw new MediaSdkError('Cannot combine durationSeconds with musicLengthMs for audio.music', {
        code: 'invalid_request',
        source: 'local',
        invalidParam: 'music_length_ms',
      });
    }
    const useDurationSecondsWire = request.durationWireKey === 'duration';
    const musicLengthMs =
      request.musicLengthMs !== undefined
        ? request.musicLengthMs
        : !useDurationSecondsWire && request.durationSeconds !== undefined
          ? Math.round(request.durationSeconds * 1000)
          : undefined;
    const durationSec =
      useDurationSecondsWire && request.durationSeconds !== undefined
        ? Math.round(request.durationSeconds)
        : undefined;
    return submitAudio(
      'music',
      '/audio/music',
      request.model.trim(),
      {
        model: request.model.trim(),
        parameters: {
          ...(request.parameters ?? {}),
          prompt: request.prompt,
          ...(musicLengthMs !== undefined ? { music_length_ms: musicLengthMs } : {}),
          ...(durationSec !== undefined ? { duration: durationSec } : {}),
        },
      },
      request,
      execCtx,
    );
  };

  const submitSoundEffectsInternal = async (
    request: AudioSoundEffectsRequest,
    execCtx?: InternalExecutionContext,
  ): Promise<TaskSubmissionReceipt> => {
    if (!request.model?.trim()) {
      throw new MediaSdkError('audio.soundEffects requires a non-empty model', {
        code: 'invalid_request',
        source: 'local',
        invalidParam: 'model',
      });
    }
    if (!request.text?.trim()) {
      throw new MediaSdkError('audio.soundEffects requires non-empty text', {
        code: 'invalid_request',
        source: 'local',
        invalidParam: 'text',
      });
    }
    return submitAudio(
      'sound_effects',
      '/audio/sound-effects',
      request.model.trim(),
      {
        model: request.model.trim(),
        parameters: {
          ...(request.parameters ?? {}),
          text: request.text,
          ...(request.durationSeconds !== undefined ? { duration_seconds: request.durationSeconds } : {}),
          ...(request.loop !== undefined ? { loop: request.loop } : {}),
          ...(request.promptInfluence !== undefined ? { prompt_influence: request.promptInfluence } : {}),
        },
      },
      request,
      execCtx,
    );
  };

  const submitSpeech = (request: AudioSpeechRequest) => submitSpeechInternal(request);
  const submitMusic = (request: AudioMusicRequest) => submitMusicInternal(request);
  const submitSoundEffects = (request: AudioSoundEffectsRequest) => submitSoundEffectsInternal(request);

  const speech = async (
    request: AudioSpeechRequest,
    execCtx?: InternalExecutionContext,
  ): Promise<AudioGenerationResult> => {
    const effectiveDeadline = resolveDeadlineAt(request.timeoutMs, request.deadlineAt, ctx.timeouts.audio);
    const scopedRequest: AudioSpeechRequest = {
      ...request,
      timeoutMs: undefined,
      deadlineAt: effectiveDeadline,
    };
    const receipt = await submitSpeechInternal(scopedRequest, execCtx);
    return wait(receipt.taskId, {
      ...scopedRequest,
      model: receipt.model,
      idempotencyKey: receipt.idempotencyKey,
    });
  };

  const music = async (
    request: AudioMusicRequest,
    execCtx?: InternalExecutionContext,
  ): Promise<AudioGenerationResult> => {
    const effectiveDeadline = resolveDeadlineAt(request.timeoutMs, request.deadlineAt, ctx.timeouts.audio);
    const scopedRequest: AudioMusicRequest = {
      ...request,
      timeoutMs: undefined,
      deadlineAt: effectiveDeadline,
    };
    const receipt = await submitMusicInternal(scopedRequest, execCtx);
    return wait(receipt.taskId, {
      ...scopedRequest,
      model: receipt.model,
      idempotencyKey: receipt.idempotencyKey,
    });
  };

  const soundEffects = async (
    request: AudioSoundEffectsRequest,
    execCtx?: InternalExecutionContext,
  ): Promise<AudioGenerationResult> => {
    const effectiveDeadline = resolveDeadlineAt(request.timeoutMs, request.deadlineAt, ctx.timeouts.audio);
    const scopedRequest: AudioSoundEffectsRequest = {
      ...request,
      timeoutMs: undefined,
      deadlineAt: effectiveDeadline,
    };
    const receipt = await submitSoundEffectsInternal(scopedRequest, execCtx);
    return wait(receipt.taskId, {
      ...scopedRequest,
      model: receipt.model,
      idempotencyKey: receipt.idempotencyKey,
    });
  };

  return {
    submitSpeech,
    speech,
    submitMusic,
    music,
    submitSoundEffects,
    soundEffects,
    getTask,
    wait,
    resume: wait,
  };
}
