// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { MediaGatewayProvider, useMediaGateway } from './MediaGatewayContext';
import { MotionTimelineMedia } from './MotionTimelineMedia';
import { usePlayerStore } from '../player/store/playerStore';
import { I18nProvider } from '../i18n/I18n';
import { generateAsset, invalidateGatewayCache, type GenerationJob, type Model } from './gatewayClient';
import { MediaGenerator, generationParameters } from './MediaGenerator';
import { generationOptions } from '../../../shared/generation-options';
import { ArtifactViewActive } from './ArtifactViewState';
import { Timeline } from '../player/components/Timeline';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined;
afterEach(() => { act(() => root?.unmount()); root = undefined; document.body.innerHTML = ''; usePlayerStore.getState().reset(); vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); });
const model: Model = { id: 'codex:image-generation', provider: 'codex', modelId: 'image-generation', label: 'Codex Image', modality: 'image', source: 'builtin', mode: 'text-to-image' };
function Trigger() { const gateway = useMediaGateway(); return <button onClick={() => gateway?.openGenerator()}>Open generator</button>; }
function button(text: string) { const found = Array.from(document.querySelectorAll('button')).find(el => el.textContent === text); if (!found) throw new Error('Missing ' + text); return found; }
function type(selector: string, value: string) { const el = document.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector)!; Object.getOwnPropertyDescriptor(el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype, 'value')!.set!.call(el, value); el.dispatchEvent(new Event('input', { bubbles: true })); }

it('reports file picker failures via the shared floating Toast', async () => {
  usePlayerStore.setState({ timelineProjectId: 'project' });
  const fileDrop = vi.fn().mockRejectedValue(new Error('This file format is not supported.'));
  const host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(<I18nProvider initialLocale="en"><MediaGatewayProvider>
    <MotionTimelineMedia projectId="project" compositionId="main" disabled={false} onFileDrop={fileDrop} />
  </MediaGatewayProvider></I18nProvider>));
  const input = host.querySelector<HTMLInputElement>('input[type="file"]')!;
  Object.defineProperty(input, 'files', { value: [new File(['test'], 'invalid.png', { type: 'image/png' })] });
  await act(async () => input.dispatchEvent(new Event('change', { bubbles: true })));
  expect(fileDrop).toHaveBeenCalledOnce();
  expect(document.querySelector('.hf-toast-viewport [role="alert"]')?.textContent).toBe('This file format is not supported.');
});

it('hides the empty guide during generation, restores it on close, and removes it after placement until undo', async () => {
  usePlayerStore.setState({ timelineProjectId: 'project', timelineReady: true, duration: 6 });
  const job = { id: 'completed', projectId: 'project', state: 'completed', prompt: 'a forest', model,
    assets: [{ path: 'assets/generated/one.png', bytes: 1000, mimeType: 'image/png' }] } as GenerationJob;
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url.includes('models/capabilities')) return Response.json({ providers: [{ id: 'codex', available: true }], routes: {} });
    if (url.includes('/models?')) return Response.json({ models: [model], nextOffset: null });
    if (url.includes('project/status')) return Response.json({ projectId: 'project' });
    if (url.includes('/generations?')) return Response.json({ jobs: [job] });
    throw new Error('Unexpected request ' + url);
  }));
  const place = vi.fn(async () => { usePlayerStore.setState({ elements: [{ id: 'image', tag: 'img', src: job.assets[0].path, start: 0, duration: 3, track: 0 }] }); });
  const host = document.createElement('div'); document.body.append(host); root = createRoot(host);
  await act(async () => root!.render(<I18nProvider initialLocale="en"><MediaGatewayProvider>
    <MotionTimelineMedia projectId="project" compositionId="main" disabled={false} onAssetDrop={place} />
    <Timeline onFileDrop={() => {}} />
  </MediaGatewayProvider></I18nProvider>));
  const guide = () => document.querySelector<HTMLElement>('[data-motion-empty-media]');
  const open = () => guide()!.querySelector<HTMLButtonElement>('.motion-media-primary')!.click();
  expect(guide()!.style.visibility).toBe('');
  const opener = guide()!.querySelector<HTMLButtonElement>('.motion-media-primary')!;
  vi.spyOn(opener, 'getBoundingClientRect').mockReturnValue(new DOMRect(800, 700, 80, 32));
  await act(async () => open());
  expect(guide()!.style.visibility).toBe('hidden');
  expect(guide()!.hasAttribute('inert')).toBe(true);
  const generator = document.querySelector<HTMLElement>('.motion-generator')!;
  expect(Number.parseFloat(generator.style.left)).toBeGreaterThan(12);
  await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="Close media generator"]')!.click());
  expect(guide()!.style.visibility).toBe('');
  await act(async () => open());
  await act(async () => button('Place on timeline').click());
  expect(place).toHaveBeenCalledTimes(1);
  expect(guide()).toBeNull();
  await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="Close media generator"]')!.click());
  expect(guide()).toBeNull();
  await act(async () => usePlayerStore.setState({ elements: [] }));
  expect(guide()!.style.visibility).toBe('');
});

it('generates for its own project while another project is globally active, then places at its selected range', async () => {
  vi.useFakeTimers(); usePlayerStore.setState({ timelineProjectId: 'native-project', rangeSelection: { t0: 2, t1: 7 } });
  const place = vi.fn().mockResolvedValue(undefined);
  const jobs: GenerationJob[] = []; let submitted: Record<string, unknown> | undefined;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url.includes('models/capabilities')) return Response.json({ providers: [{ id: 'codex', available: true }], agents: [], routes: {}, capabilities: [] });
    if (url.includes('/models?')) return Response.json({ models: [model], nextOffset: null });
    if (url.includes('project/status')) return Response.json({ projectId: url.includes('projectId=native-project') ? 'native-project' : 'workspace-project' });
    if ((url.endsWith('/generations') || url.endsWith('/models/generate')) && init?.method === 'POST') {
      submitted = JSON.parse(init.body as string);
      const job = { id: 'job-1', projectId: 'native-project', state: 'queued', prompt: 'a forest', model, modality: 'image', parameters: {}, createdAt: 1, updatedAt: 1, requestHash: 'hash', assets: [] } as GenerationJob;
      jobs.push(job); return Response.json({ job });
    }
    if (url.includes('/generations?')) return Response.json({ jobs });
    throw new Error('Unexpected request ' + url);
  }));
  const host = document.createElement('div'); document.body.append(host); root = createRoot(host);
  const render = (timeline: boolean) => <I18nProvider initialLocale="en"><MediaGatewayProvider><Trigger />{timeline && <MotionTimelineMedia projectId="native-project" compositionId="main" disabled={false} onAssetDrop={place} />}</MediaGatewayProvider></I18nProvider>;
  await act(async () => root!.render(render(true)));
  await act(async () => button('Open generator').click());
  await act(async () => type('textarea[aria-label="Describe your media"]', 'a forest'));
  await act(async () => button('Generate').click());
  expect(submitted).toMatchObject({ projectId: 'native-project', model: model.id, modality: 'image', parameters: { aspect_ratio: '16:9' }, usage: { compositionId: 'main' } });
  expect(String(submitted?.idempotencyKey)).toMatch(/-0$/);
  expect(document.body.textContent).not.toContain('Place on timeline');
  jobs[0] = { ...jobs[0], state: 'completed', assets: [{ path: 'assets/generated/one.png', bytes: 1000, mimeType: 'image/png' }, { path: 'assets/generated/two.png', bytes: 1000, mimeType: 'image/png' }] };
  await act(async () => { await vi.advanceTimersByTimeAsync(1600); });
  await act(async () => button('Place on timeline').click());
  expect(place).toHaveBeenCalledWith('assets/generated/one.png', { start: 2, track: 0 }, 5, true);
  await act(async () => root!.render(render(false)));
  await act(async () => button('Place on timeline').click());
  expect(place).toHaveBeenCalledTimes(1);
  expect(document.body.textContent).toContain('Could not place the asset on the timeline.');
});

it('edits a reference with a supported model, preserves placement and applies only the explicitly chosen result', async () => {
  usePlayerStore.setState({ timelineProjectId: 'native' });
  vi.useFakeTimers(); const replace = vi.fn().mockResolvedValue(undefined); const place = vi.fn();
  const reference = { key: 'image', elementId: 'image', path: 'assets/original.png', src: 'assets/original.png', modality: 'image' as const, label: 'Forest' };
  let submitted: Record<string, unknown> | undefined;
  const jobs: GenerationJob[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url.includes('models/capabilities')) return Response.json({ providers: [{ id: 'codex', available: true }, { id: 'fal', available: true }], routes: { image: 'fal:flux' } });
    if (url.includes('/models?')) return Response.json({ models: [{ ...model, supportsImageReference: true }, { ...model, id: 'fal:flux', provider: 'fal', label: 'Flux' }], nextOffset: null });
    if (url.includes('project/status')) return Response.json({ projectId: 'native' });
    if ((url.endsWith('/generations') || url.endsWith('/models/generate')) && init?.method === 'POST') {
      submitted = JSON.parse(init.body as string);
      const job = { id: 'edited-image', projectId: 'native', state: 'completed', model, prompt: 'golden sunset', reference: { path: reference.path, sha256: 'test', mimeType: 'image/png', bytes: 20 }, assets: [{ path: 'assets/generated/sunset.png', mimeType: 'image/png', bytes: 20 }] } as GenerationJob;
      jobs.push(job); return Response.json({ job });
    }
    if (url.includes('/generations?')) return Response.json({ jobs });
    throw new Error(url);
  }));
  const host = document.createElement('div'); document.body.append(host); root = createRoot(host);
  await act(async () => root!.render(<I18nProvider initialLocale="en"><MediaGenerator request={{ id: 'edit', intent: 'edit', selection: reference, prompt: 'golden sunset', placement: { start: 2, duration: 6, track: 1 }, target: { projectId: 'native', compositionId: 'main', place, replace, currentPlacement: () => ({ start: 2, duration: 6, track: 1 }), importFiles: async () => {} } }} onClose={() => {}} onSettings={() => {}} /></I18nProvider>));
  expect(document.querySelector('select[aria-label="Generation model"]')?.textContent).not.toContain('Flux');
  expect(document.querySelector('input[type="number"]')?.hasAttribute('disabled')).toBe(true);
  await act(async () => button('Generate').click());
  expect(submitted).toMatchObject({ referenceAsset: 'assets/original.png', model: model.id, usage: { compositionId: 'main', elementId: 'image', property: 'src' } });
  expect(place).not.toHaveBeenCalled(); expect(replace).not.toHaveBeenCalled();
  await act(async () => button('Replace selected image').click());
  expect(replace).toHaveBeenCalledExactlyOnceWith('assets/generated/sunset.png', reference);
  expect(place).not.toHaveBeenCalled(); expect(document.body.textContent).toContain('Replaced · undo in timeline');
});

it('hides generation controls with the owning Viewer without losing the unsent prompt or submitting a request', async () => {
  const fetcher = vi.fn(async (url: string) => {
    if (url.includes('models/capabilities')) return Response.json({ providers: [{ id: 'codex', available: true }], routes: {} });
    if (url.includes('/models?')) return Response.json({ models: [model], nextOffset: null });
    if (url.endsWith('project/status')) return Response.json({ projectId: 'project' });
    if (url.includes('/generations?')) return Response.json({ jobs: [] });
    throw new Error('Unexpected request ' + url);
  });
  vi.stubGlobal('fetch', fetcher);
  const host = document.createElement('div'); document.body.append(host); root = createRoot(host);
  const renderActive = async (active: boolean) => act(async () => root!.render(<I18nProvider initialLocale="en"><ArtifactViewActive.Provider value={active}><MediaGatewayProvider><Trigger /></MediaGatewayProvider></ArtifactViewActive.Provider></I18nProvider>));
  await renderActive(true); await act(async () => button('Open generator').click());
  await act(async () => type('textarea[aria-label="Describe your media"]', 'keep this draft'));
  const generator = document.querySelector('.motion-generator')!;
  await renderActive(false);
  expect(generator.closest('[hidden][inert]')).not.toBeNull();
  await renderActive(true);
  expect(generator.closest('[hidden]')).toBeNull();
  expect(document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Describe your media"]')!.value).toBe('keep this draft');
  expect(fetcher.mock.calls.every(([url]) => !url.endsWith('/generations'))).toBe(true);
});

it('fills displayed video defaults for OpenDesign and Account models in MediaGenerator while preserving manual edits, saved defaults, and auto duration (-1)', async () => {
  invalidateGatewayCache();
  const makeVideo = (provider: 'opendesign' | 'account', modelId: string, label: string, nativeOptions: Record<string, unknown>, defaults?: Record<string, unknown>): Model => {
    const base: Model = {
      id: `${provider}:${modelId}`,
      provider,
      modelId,
      label,
      modality: 'video',
      mode: 'text-to-video',
      source: 'live',
      nativeOptions,
      ...(defaults ? { defaults } : {}),
    };
    return { ...base, generationOptions: generationOptions(base) };
  };

  const happywan = makeVideo('opendesign', 'happywan', 'HappyWan', {
    supports_auto_duration: true,
    durations: [5, -1, 2, 3, 4, ...Array.from({ length: 40 }, (_, i) => i + 6)],
    resolutions: ['720p', '480p', '1080p'],
    ratios: ['16:9', '9:16', '1:1'],
  });
  const seedance26 = makeVideo('account', 'doubao-seedance-2-6-261215', 'Seedance 2.6', {
    ratios: ['16:9', '9:16', 'adaptive'],
    resolutions: ['720p', '1080p', '4K'],
    durations: { default: 5, values: Array.from({ length: 27 }, (_, i) => i + 4) },
    supports_auto_duration: false,
  });
  const happywanSaved = makeVideo('opendesign', 'happywan', 'HappyWan', happywan.nativeOptions!, {
    ratio: '9:16',
    duration: 8,
    resolution: '1080p',
  });
  const flaggedAdaptive = makeVideo('opendesign', 'doubao-seedance-2-6-flash-261215', 'Seedance 2.6 Flash', {
    first_frame_requires_adaptive_ratio: true,
    ratios: ['16:9', '9:16', 'adaptive'],
    resolutions: ['720p', '1080p'],
    durations: [5, 10],
  });

  // Direct helper coverage: OpenDesign & Account defaults, invalid timeline duration fallback, user overrides, saved defaults, auto duration -1, and first-frame adaptive ratio.
  expect(generationParameters(happywan, '16:9', 5, {})).toEqual({
    ratio: '16:9',
    duration: 5,
    resolution: '720p',
  });
  expect(generationParameters(seedance26, '16:9', 3, {})).toEqual({
    ratio: '16:9',
    duration: 5,
    resolution: '720p',
    generate_audio: true,
  });
  expect(generationParameters(seedance26, '9:16', 10, {}, { explicitRatio: true, explicitDuration: true })).toEqual({
    ratio: '9:16',
    duration: 10,
    resolution: '720p',
    generate_audio: true,
  });
  expect(generationParameters(happywanSaved, '16:9', 5, {}, { explicitRatio: false, explicitDuration: false })).toEqual({
    ratio: '9:16',
    duration: 8,
    resolution: '1080p',
  });
  expect(generationParameters(happywan, '16:9', 5, { duration: -1, videos: [{ asset_id: 'vid_ref_1' }] })).toEqual({
    duration: -1,
    videos: [{ asset_id: 'vid_ref_1' }],
    ratio: '16:9',
    resolution: '720p',
  });
  expect(generationParameters(flaggedAdaptive, '16:9', 5, { images: [{ asset_id: 'img_1', role: 'first_frame' }] })).toEqual({
    images: [{ asset_id: 'img_1', role: 'first_frame' }],
    duration: 5,
    resolution: '720p',
  });

  // End-to-end Timeline/MediaGenerator submit + direct generateAsset fallback via cached catalog.
  usePlayerStore.setState({ timelineProjectId: 'native-project', rangeSelection: { t0: 0, t1: 3 } });
  const submittedPayloads: Record<string, unknown>[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url.includes('models/capabilities')) {
      return Response.json({
        providers: [
          { id: 'opendesign', available: true },
          { id: 'account', available: true },
        ],
        agents: [],
        routes: { video: seedance26.id },
        capabilities: [],
      });
    }
    if (url.includes('/models?')) return Response.json({ models: [happywan, seedance26], nextOffset: null });
    if (url.includes('project/status')) return Response.json({ projectId: 'native-project' });
    if (url.endsWith('/models/generate') && init?.method === 'POST') {
      const body = JSON.parse(init.body as string) as Record<string, unknown>;
      submittedPayloads.push(body);
      return Response.json({
        job: {
          id: `job-${submittedPayloads.length}`,
          projectId: 'native-project',
          state: 'queued',
          prompt: String(body.prompt ?? ''),
          model: body.model === happywan.id ? happywan : seedance26,
          modality: 'video',
          parameters: (body.parameters as Record<string, unknown>) ?? {},
          createdAt: 1,
          updatedAt: 1,
          requestHash: 'hash',
          assets: [],
        } as GenerationJob,
      });
    }
    if (url.includes('/generations?')) return Response.json({ jobs: [] });
    throw new Error('Unexpected request ' + url);
  }));

  const host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(<I18nProvider initialLocale="en"><MediaGatewayProvider>
    <MotionTimelineMedia projectId="native-project" compositionId="main" disabled={false} />
  </MediaGatewayProvider></I18nProvider>));
  await act(async () => button('Generate media').click());
  await act(async () => button('Video').click());
  await act(async () => type('textarea[aria-label="Describe your media"]', 'Coastal drone shot'));
  await act(async () => button('Generate').click());
  expect(submittedPayloads[0]).toMatchObject({
    modality: 'video',
    model: seedance26.id,
    parameters: {
      ratio: '16:9',
      duration: 5,
      resolution: '720p',
      generate_audio: true,
    },
  });

  // Direct gatewayClient.generateAsset call omitting video defaults still fills missing displayed defaults from cached catalog.
  await generateAsset({
    modality: 'video',
    model: happywan.id,
    prompt: 'Direct gateway submit',
    projectId: 'native-project',
    parameters: {},
  });
  expect(submittedPayloads[1]).toMatchObject({
    modality: 'video',
    model: happywan.id,
    parameters: {
      ratio: '16:9',
      duration: 5,
      resolution: '720p',
    },
  });
});
