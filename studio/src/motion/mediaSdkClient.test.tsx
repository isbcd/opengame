// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { classifyMediaErrorCategory } from '@powerformer-internal/media-sdk';
import { classifyMediaUiAction, createMediaFrontendClient } from '@powerformer-internal/media-sdk/browser';
import type { Model } from '../../../shared/gateway';
import { buildOpenGameEstimateRequest, formatEstimatedCreditsBadge, useOpenGameMediaEstimate } from './mediaSdkClient';
import { generationParameters } from './MediaGenerator';
import { applyGenerationOptionChange, modelPromptMaxLength } from './parameterLinkage';
import { isProviderLimitOrAuthError } from '../scenario/steps/stepUtils';
import { detectMonetizationGateFromError } from './monetization/monetizationGateBus';

const seedreamModel: Model = {
  id: 'account:seedream-5.5',
  provider: 'account',
  modelId: 'seedream-5.5',
  label: 'Seedream 5.5',
  modality: 'image',
  mode: 'text-to-image',
};

const byokFalModel: Model = {
  id: 'fal:fal-ai/flux/schnell',
  provider: 'fal',
  modelId: 'fal-ai/flux/schnell',
  label: 'Flux Schnell',
  modality: 'image',
  mode: 'text-to-image',
};

describe('mediaSdkClient full-stack frontend bridge', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    host.remove();
  });

  it('builds estimate payloads only for OpenDesign/account models and skips BYOK models', () => {
    expect(buildOpenGameEstimateRequest({
      model: seedreamModel,
      parameters: { aspect_ratio: '1:1', resolution: '1K' },
      referenceCount: 1,
    })).toEqual({
      model: 'seedream-5.5',
      operation: 'edits',
      ratio: '1:1',
      resolution: '1K',
      inputImages: 1,
    });

    expect(buildOpenGameEstimateRequest({
      model: seedreamModel,
      parameters: { size: '2K' },
    })).toEqual({
      model: 'seedream-5.5',
      size: '2K',
    });

    expect(buildOpenGameEstimateRequest({
      model: {
        id: 'account:wan-2.7',
        provider: 'account',
        modelId: 'wan-2.7',
        label: 'Wan 2.7',
        modality: 'video',
        mode: 'text-to-video',
      },
      parameters: { ratio: '16:9', duration: 5, generate_audio: true },
    })).toEqual({
      model: 'wan-2.7',
      ratio: '16:9',
      duration: 5,
      audio: 'on',
    });

    expect(buildOpenGameEstimateRequest({
      model: byokFalModel,
      parameters: { image_size: 'square' },
    })).toBeNull();

    const speechModel: Model = {
      id: 'account:byteplus-tts-2',
      provider: 'account',
      modelId: 'byteplus-tts-2',
      label: 'BytePlus TTS 2.0',
      modality: 'audio',
      mode: 'text-to-speech',
    };
    expect(buildOpenGameEstimateRequest({ model: speechModel, prompt: '' })).toBeNull();
    expect(buildOpenGameEstimateRequest({ model: speechModel, prompt: '你好世界' })).toEqual({
      model: 'byteplus-tts-2',
      inputCharacters: 4,
    });

    const musicModel: Model = {
      id: 'account:elevenlabs-music-v2',
      provider: 'account',
      modelId: 'elevenlabs-music-v2',
      label: 'Eleven Music v2',
      modality: 'audio',
      mode: 'text-to-audio',
    };
    expect(buildOpenGameEstimateRequest({ model: musicModel, parameters: {} })).toBeNull();
    expect(buildOpenGameEstimateRequest({ model: musicModel, parameters: { music_length_ms: 15000 } })).toEqual({
      model: 'elevenlabs-music-v2',
      audioDurationMillis: 15000,
    });

    const happywanModel: Model = {
      id: 'account:happywan',
      provider: 'account',
      modelId: 'happywan',
      label: 'HappyWan',
      modality: 'video',
      mode: 'text-to-video',
      nativeOptions: {
        ratios: ['16:9', '9:16'],
        resolutions: ['720p', '480p'],
        durations: [5, 10],
      },
      defaults: { ratio: '16:9', resolution: '720p', duration: 5 },
    };
    expect(buildOpenGameEstimateRequest({ model: happywanModel, parameters: {} })).toEqual({
      model: 'happywan',
      ratio: '16:9',
      resolution: '720p',
      duration: 5,
    });
  });

  it('fetches live pre-flight credit estimates via @powerformer-internal/media-sdk/react', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      credits: 15,
      exact: true,
      isEstimate: false,
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }));

    const client = createMediaFrontendClient({
      endpoint: '/motion-api/media-sdk',
      fetcher: fetchMock as unknown as typeof fetch,
    });

    function Probe() {
      const { estimate } = useOpenGameMediaEstimate({
        active: true,
        model: seedreamModel,
        parameters: { aspect_ratio: '1:1', resolution: '1K' },
        client,
        forceEnable: true,
      });
      return <span data-testid="badge">{formatEstimatedCreditsBadge(estimate, 2) ?? ''}</span>;
    }

    await act(async () => {
      root.render(<Probe />);
    });
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="badge"]')?.textContent).toBe('30');
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String((fetchMock.mock.calls[0] as unknown[])[0])).toBe('/motion-api/media-sdk/estimate');
  });

  it('skips estimate requests when inactive (e.g. Cloud guest mode)', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      credits: 15,
      exact: true,
      isEstimate: false,
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }));

    const client = createMediaFrontendClient({
      endpoint: '/motion-api/media-sdk',
      fetcher: fetchMock as unknown as typeof fetch,
    });

    function InactiveProbe() {
      const { estimate } = useOpenGameMediaEstimate({
        active: false,
        model: seedreamModel,
        parameters: { aspect_ratio: '1:1', resolution: '1K' },
        client,
        forceEnable: true,
      });
      return <span data-testid="badge">{formatEstimatedCreditsBadge(estimate) ?? ''}</span>;
    }

    await act(async () => {
      root.render(<InactiveProbe />);
    });
    await new Promise(resolve => setTimeout(resolve, 250));
    expect(fetchMock).not.toHaveBeenCalled();
    expect(host.querySelector('[data-testid="badge"]')?.textContent).toBe('');
  });

  it('aligns SDK error taxonomy & 8-state uiAction 1:1 with OpenGame monetization gate behavior', () => {
    expect(classifyMediaErrorCategory({ code: 'concurrency_limit' })).toBe('tenant_concurrency');
    expect(classifyMediaUiAction({ code: 'concurrency_limit' })).toBe('concurrency_limit');
    expect(classifyMediaUiAction({ code: 'provider_overloaded' })).toBe('wait_and_retry');
    expect(classifyMediaUiAction({ code: 'account_not_entitled' })).toBe('upgrade');
    expect(classifyMediaUiAction({ code: 'billing_past_due' })).toBe('topup');
    expect(classifyMediaUiAction({ code: 'balance_low' })).toBe('topup');

    expect(detectMonetizationGateFromError({ status: 402, code: 'insufficient_credits' })).toMatchObject({ kind: 'balance', reason: 'insufficient_balance' });
    expect(detectMonetizationGateFromError({ code: 'quota_exceeded' })).toMatchObject({ kind: 'balance', reason: 'quota_exceeded' });
    expect(detectMonetizationGateFromError({ code: 'concurrency_limit' })).toMatchObject({ kind: 'concurrency', reason: 'concurrency_limit' });
    expect(detectMonetizationGateFromError({ code: 'video_concurrency_limit_exceeded' })).toMatchObject({ kind: 'concurrency', reason: 'concurrency_limit' });
    expect(detectMonetizationGateFromError({ code: 'account_not_entitled' })).toMatchObject({ kind: 'plan', reason: 'plan_not_included' });
    expect(detectMonetizationGateFromError({ status: 503, message: 'insufficient balance' })).toBeNull();
    expect(detectMonetizationGateFromError({ status: 400, code: 'content_policy_violation' })).toBeNull();
  });

  it('converges MediaGenerator, parameterLinkage, prompt max-length, and Scenario stepUtils onto SDK capabilities', () => {
    const profiledImage: Model = {
      id: 'account:seedream-5.5',
      provider: 'account',
      modelId: 'seedream-5.5',
      label: 'Seedream 5.5',
      modality: 'image',
      mode: 'text-to-image',
      nativeOptions: {
        profiles: {
          generations: {
            profiles: [
              { aspect_ratio: '1:1', resolution: '2K' },
              { aspect_ratio: '16:9', resolution: '1K' },
            ],
            default: { aspect_ratio: '1:1', resolution: '2K' },
          },
        },
      },
    };
    // MediaGenerator maps official AMR image ratio + auto-paired resolution via SDK capabilities
    expect(generationParameters(profiledImage, '16:9', 3, {})).toEqual({
      aspect_ratio: '16:9',
      resolution: '1K',
    });

    // Shared parameterLinkage clears incompatible 2K when switching aspect_ratio to 16:9
    expect(
      applyGenerationOptionChange(
        profiledImage,
        { aspect_ratio: '1:1', resolution: '2K' },
        { key: 'aspect_ratio', label: 'Aspect ratio', kind: 'choice' },
        '16:9',
      ),
    ).toEqual({ aspect_ratio: '16:9' });

    // MediaGenerator respects firstFrameFollowsInputRatio and clamps video duration for official AMR video
    const wanVideo: Model = {
      id: 'account:wan-2.7',
      provider: 'account',
      modelId: 'wan-2.7',
      label: 'Wan 2.7',
      modality: 'video',
      mode: 'text-to-video',
      nativeOptions: {
        ratios: ['16:9', '9:16'],
        durations: [5, 10],
      },
    };
    expect(generationParameters(wanVideo, '16:9', 6, {}, false)).toEqual({
      ratio: '16:9',
      duration: 5,
    });
    expect(generationParameters(wanVideo, '16:9', 9, {}, true)).toEqual({
      duration: 10,
    });

    // modelPromptMaxLength honors live model limits and falls back cleanly
    expect(modelPromptMaxLength(
      { ...seedreamModel, limits: { max_prompt_length: 1024 } } as Model,
      20000,
    )).toBe(1024);
    expect(modelPromptMaxLength(seedreamModel, 450)).toBe(450);

    // Scenario stepUtils delegates structured & string limit/auth classification to SDK classifyMediaUiAction
    expect(isProviderLimitOrAuthError({ code: 'concurrency_limit', message: 'busy' })).toBe(true);
    expect(isProviderLimitOrAuthError({ status: 402, code: 'balance_low' })).toBe(true);
    expect(isProviderLimitOrAuthError('Account has insufficient credits')).toBe(true);
    expect(isProviderLimitOrAuthError('concurrent limit reached')).toBe(true);
    expect(isProviderLimitOrAuthError('random syntax error')).toBe(false);
  });
});
