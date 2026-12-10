// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { classifyMediaErrorCategory } from '@opendesignai/media-sdk';
import { classifyMediaUiAction, createMediaFrontendClient } from '@opendesignai/media-sdk/browser';
import type { Model } from '../../../shared/gateway';
import { buildOpenGameEstimateRequest, formatEstimatedCreditsBadge, useOpenGameMediaEstimate } from './mediaSdkClient';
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
      ratio: '1:1',
      resolution: '1K',
      inputImages: 1,
    });

    expect(buildOpenGameEstimateRequest({
      model: byokFalModel,
      parameters: { image_size: 'square' },
    })).toBeNull();
  });

  it('fetches live pre-flight credit estimates via @opendesignai/media-sdk/react', async () => {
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
});
