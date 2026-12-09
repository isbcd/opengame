/**
 * Audio modality client (`/api/v1/media/audio/speech`, `/audio/music`, `/audio/sound-effects`, `/audio/tasks/:taskId`).
 *
 * Preserves speech word/character alignment timestamps returned in `result`.
 */

import { MediaSdkError } from '../errors.ts';
import { validateTaskId, type ResolvedClientContext } from '../http.ts';
import { pollTaskUntilTerminal, submitMediaTask } from '../tasks.ts';
import type {
  AudioGenerationResult,
  AudioMusicRequest,
  AudioSoundEffectsRequest,
  AudioSpeechRequest,
  AudioTaskState,
  DownloadedMedia,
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
    downloadAsset: async (index = 0, options = {}): Promise<DownloadedMedia> => {
      const asset = state.assets[index];
      if (!asset?.url) {
        throw new MediaSdkError(`Audio task ${state.taskId} has no output asset at index ${index}`, {
          code: 'asset_not_found',
          source: 'download',
          taskId: state.taskId,
        });
      }
      return ctx.downloadBytes(asset.url, {
        authenticated: false,
        signal: options.signal,
        modality: 'audio',
        taskId: state.taskId,
      });
    },
  });

  const submitAudio = (
    operation: 'speech' | 'music' | 'sound_effects',
    endpoint: string,
    model: string,
    payload: Record<string, unknown>,
    controls: RequestControlOptions,
  ): Promise<TaskSubmissionReceipt> =>
    submitMediaTask(ctx, {
      modality: 'audio',
      model,
      endpoint,
      payload,
      keyPrefix: 'aud',
      operation,
      controls,
    });

  const getTask = async (
    taskId: string,
    options: { signal?: AbortSignal; timeoutMs?: number; deadlineAt?: number } = {},
  ): Promise<AudioTaskState> => {
    const id = validateTaskId(taskId, 'audio taskId');
    const { data } = await ctx.apiJson<Record<string, unknown>>(
      `/audio/tasks/${encodeURIComponent(id)}`,
      {
        method: 'GET',
        signal: options.signal,
        timeoutMs: options.timeoutMs ?? ctx.timeouts.request,
        deadlineAt: options.deadlineAt,
      },
    );
    return normalizeAudioTaskState(id, data);
  };

  const wait = async (
    taskId: string,
    options: RequestControlOptions & { readonly model?: string; readonly idempotencyKey?: string } = {},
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
      fetchState: () => getTask(id, { signal: options.signal, deadlineAt: options.deadlineAt }),
      getStatus: s => s.status,
      getError: s => s.error,
    });
    if (!finalState.assets.length) {
      throw new MediaSdkError(`Audio task ${id} succeeded without any output assets`, {
        code: 'empty_media_output',
        source: 'api',
        taskId: id,
      });
    }
    return attachResultHelpers(finalState, options.idempotencyKey);
  };

  const submitSpeech = async (request: AudioSpeechRequest): Promise<TaskSubmissionReceipt> => {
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
    );
  };

  const submitMusic = async (request: AudioMusicRequest): Promise<TaskSubmissionReceipt> => {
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
    const musicLengthMs =
      request.musicLengthMs !== undefined
        ? request.musicLengthMs
        : request.durationSeconds !== undefined
          ? Math.round(request.durationSeconds * 1000)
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
        },
      },
      request,
    );
  };

  const submitSoundEffects = async (request: AudioSoundEffectsRequest): Promise<TaskSubmissionReceipt> => {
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
    );
  };

  const speech = async (request: AudioSpeechRequest): Promise<AudioGenerationResult> => {
    const receipt = await submitSpeech(request);
    return wait(receipt.taskId, { ...request, model: receipt.model, idempotencyKey: receipt.idempotencyKey });
  };

  const music = async (request: AudioMusicRequest): Promise<AudioGenerationResult> => {
    const receipt = await submitMusic(request);
    return wait(receipt.taskId, { ...request, model: receipt.model, idempotencyKey: receipt.idempotencyKey });
  };

  const soundEffects = async (request: AudioSoundEffectsRequest): Promise<AudioGenerationResult> => {
    const receipt = await submitSoundEffects(request);
    return wait(receipt.taskId, { ...request, model: receipt.model, idempotencyKey: receipt.idempotencyKey });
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
