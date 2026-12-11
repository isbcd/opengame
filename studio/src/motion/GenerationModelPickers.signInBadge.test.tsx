// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Model } from '../../../shared/gateway';
import { I18nProvider } from '../i18n/I18n';

vi.mock('./tracking', () => ({ trackMotion: vi.fn(async () => 'queued') }));
vi.mock('./gatewayClient', () => ({ gatewayRequest: vi.fn(async () => ({ state: 'authorizing' })) }));

import { CreationModelPicker } from './GenerationModelPickers';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
beforeEach(() => { container = document.body.appendChild(document.createElement('div')); root = createRoot(container); });
afterEach(() => { act(() => root.unmount()); container.remove(); document.body.innerHTML = ''; });

const imageModel = (modelId: string, label: string): Model => ({ id: `account:${modelId}`, provider: 'account', modelId, label, modality: 'image' } as Model);
const models = [imageModel('nano-banana-3-lite', 'Nano Banana 3 Lite'), imageModel('gpt-image-2.6-flare', 'GPT Image 2.6 Flare'), imageModel('nano-banana-3', 'Nano Banana 3')];

async function openPicker(props: Partial<Parameters<typeof CreationModelPicker>[0]>) {
  await act(async () => root.render(<I18nProvider initialLocale="en"><CreationModelPicker models={models} providers={[{ id: 'account', label: 'OpenDesign', available: !props.accountPrompt } as never]}
    selected={models[1]} modelHeading="Model" disabled={false} onChoose={() => {}} {...props} /></I18nProvider>));
  await act(async () => container.querySelector<HTMLButtonElement>('button[aria-label="Generation model"]')!.click());
  return Object.fromEntries([...document.querySelectorAll('[role="option"]')].map(option =>
    [option.querySelector('strong')?.textContent, option.querySelector('.om-picker-free-badge, .om-picker-lock-badge')?.textContent ?? null]));
}

it('ig_02: signed in on Free, the Nano Lite badge names its 100-image allowance instead of an unlimited "Free"', async () => {
  const badges = await openPicker({ account: { state: 'signed-in', plan: 'free', balance: '0.1000' } as never });
  expect(badges['Nano Banana 3 Lite']).toBe('100 free images');
  expect(badges['GPT Image 2.6 Flare']).toBe('Free');
  expect(badges['Nano Banana 3']).toBe('Plus');
});

it('ig_02: signed out, free models say "Free after sign-in" and the list has no footer strip', async () => {
  const badges = await openPicker({ account: { state: 'signed-out' } as never, accountPrompt: 'sign-in' });
  expect(badges['Nano Banana 3 Lite']).toBe('Free after sign-in');
  expect(badges['GPT Image 2.6 Flare']).toBe('Free after sign-in');
  expect(document.querySelector('[data-testid="picker-sign-in-footer"]')).toBeNull();
});
