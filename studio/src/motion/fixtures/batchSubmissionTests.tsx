import { pressButton, verifyClickOnly, verifyMediaScreen } from './mediaScreen.test-utils';
import { act, type ComponentProps } from 'react';
import type { Root } from 'react-dom/client';
import { expect, it, vi, type Mock } from 'vitest';
import type { Model, ProviderState } from '../../../../shared/gateway';
import { AssetComposer } from '../AssetComposer';

export function registerBatchSubmissionTests(fixture: () => {
  root: Root; container: HTMLDivElement; props: ComponentProps<typeof AssetComposer>; generate: Mock; unifiedCloudProvider: ProviderState;
}) {
  it('accepts a standalone click on the asset library Retry action', async () => {
    const { root, container, props, generate } = fixture();
    generate.mockReset().mockResolvedValue({ job: { id: 'new' } });
    await act(async () => root.render(<AssetComposer {...props} />));
    await verifyClickOnly(container, generate, true);
  });

  it.each(['pointer', 'key', 'cancel'] as const)('keeps overlapping confirmation presses independent (%s)', async held => {
    const { root, container, props, generate } = fixture();
    generate.mockReset().mockResolvedValue({ job: { id: 'new' } });
    await act(async () => root.render(<AssetComposer {...props} />));
    await verifyClickOnly(container, generate, true, held);
  });

  const inputs = [['image', false], ['video', false], ['image', true], ['video', true]] as const;
  it.each(inputs)('requires a visible confirmation for the current %s draft with standalone click=%s', async (modality, clickOnly) => {
    const { root, container, props, generate, unifiedCloudProvider } = fixture();
    const { mediaEditorDestination } = await import('../creativeStudios');
    const model: Model = { id: 'opendesign:fixture', provider: 'opendesign', modelId: 'fixture', label: 'Fixture',
      modality, mode: modality === 'video' ? 'text-to-video' : 'text-to-image', source: 'live' };
    const studio = { catalog: { catalog: { models: [model], status: { routes: {}, providers: [unifiedCloudProvider], agents: [], capabilities: [] } }, failed: false, retry: vi.fn() },
      chooseModel: vi.fn(), remember: vi.fn(), destination: mediaEditorDestination(modality === 'video' ? 'text-to-video' : 'text-to-image', model.id) };
    const edit = async (prompt: string) => {
      await act(async () => root.render(<AssetComposer {...props} draft={{ modality, prompt, references: [] }} studio={studio} />));
    };
    generate.mockReset().mockResolvedValue({ job: { id: 'new' } });
    await edit('Original');
    if (clickOnly) await verifyClickOnly(container, generate);
    else await verifyMediaScreen(container, generate, edit);
  });

  it.each(['image', 'video'] as const)('binds a parallel %s batch once and retries only the rejected items', async modality => {
    const { root, container, props, generate, unifiedCloudProvider } = fixture();
    const { mediaEditorDestination } = await import('../creativeStudios');
    const original = { binding: { owner: { user: 'first', workspace: 'shared' } } };
    const capture = vi.spyOn(await import('../chatOwner'), 'captureChatSubmission').mockReturnValue(original);
    const selected: Model = { id: 'opendesign:fixture', provider: 'opendesign', modelId: 'fixture', label: 'Fixture',
      modality, mode: modality === 'video' ? 'text-to-video' : 'text-to-image', source: 'live' };
    const onError = vi.fn();
    const onCreated = vi.fn();
    const setDraft = vi.fn();
    generate.mockReset().mockResolvedValue({ job: { id: 'new' } })
      .mockResolvedValueOnce({ job: { id: 'first' } })
      .mockRejectedValueOnce(Object.assign(new Error('Busy'), { status: 500, applied: false }))
      .mockRejectedValueOnce(Object.assign(new Error('Account'), { status: 409, code: 'DRAFT_OWNER_MISMATCH',
        current: { user: 'second', workspace: 'shared', label: 'Second' } }));
    try {
      await act(async () => root.render(<AssetComposer {...props} setDraft={setDraft} onCreated={onCreated} onError={onError}
        draft={{ modality, prompt: 'Keep the scene', batchCount: 4, references: [] }}
        studio={{ catalog: { catalog: { models: [selected], status: { routes: {}, providers: [unifiedCloudProvider], agents: [], capabilities: [] } }, failed: false, retry: vi.fn() },
          chooseModel: vi.fn(), remember: vi.fn(), destination: mediaEditorDestination(modality === 'video' ? 'text-to-video' : 'text-to-image', selected.id) }} />));
      vi.useFakeTimers();
      const click = () => act(async () => { pressButton(container.querySelector<HTMLButtonElement>('.om-creation-submit-button')!); });
      await click();
      expect(generate).toHaveBeenCalledTimes(4);
      expect(capture).toHaveBeenCalledOnce();
      expect(generate.mock.calls.every(([, bound]) => bound === original)).toBe(true);
      expect(document.querySelector('.hf-toast-viewport')?.textContent).toContain('charge its credits');
      expect(onCreated).toHaveBeenCalledTimes(2);
      // Writing resolved defaults here would look like an edit and hide the confirmation.
      expect(setDraft).not.toHaveBeenCalled();
      act(() => vi.advanceTimersByTime(600));
      await click();
      expect(generate).toHaveBeenCalledTimes(6);
      expect(generate.mock.calls.slice(4).map(([, bound]) => bound.binding.owner.user)).toEqual(['second', 'second']);
      expect(onCreated).toHaveBeenCalledTimes(4);
      expect(setDraft).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); capture.mockRestore(); }
  });

  it.each(['two conflicts', 'lost response', 'mixed', 'workspace'])('preserves the displayed owner and unresolved item IDs after %s', async scenario => {
    const { root, container, props, generate, unifiedCloudProvider } = fixture();
    const { mediaEditorDestination } = await import('../creativeStudios');
    const original = { binding: { owner: { user: 'first', workspace: 'shared' } } };
    const capture = vi.spyOn(await import('../chatOwner'), 'captureChatSubmission').mockReturnValue(original);
    const model: Model = { id: 'opendesign:fixture', provider: 'opendesign', modelId: 'fixture', label: 'Fixture',
      modality: 'image', mode: 'text-to-image', source: 'live' };
    const conflict = (user: string) => Object.assign(new Error('Changed'), { status: 409,
      code: scenario === 'workspace' ? 'DRAFT_WORKSPACE_MISMATCH' : 'DRAFT_OWNER_MISMATCH',
      current: { user, workspace: scenario === 'workspace' ? 'other' : 'shared', label: user } });
    generate.mockReset().mockResolvedValue({ job: { id: 'next' } })
      .mockResolvedValueOnce({ job: { id: 'one' } }).mockResolvedValueOnce({ job: { id: 'two' } })
      .mockRejectedValueOnce(scenario === 'two conflicts' ? conflict('second') : new TypeError('Lost'))
      .mockRejectedValueOnce(scenario === 'lost response' ? Object.assign(new Error('Unknown'), { status: 503 })
        : conflict(scenario === 'two conflicts' ? 'third' : scenario === 'workspace' ? 'first' : 'second'));
    const onError = vi.fn();
    try {
      await act(async () => root.render(<AssetComposer {...props} onError={onError}
        draft={{ modality: 'image', prompt: 'Same request', batchCount: 4, references: [] }}
        studio={{ catalog: { catalog: { models: [model], status: { routes: {}, providers: [unifiedCloudProvider], agents: [], capabilities: [] } }, failed: false, retry: vi.fn() },
          chooseModel: vi.fn(), remember: vi.fn(), destination: mediaEditorDestination('text-to-image', model.id) }} />));
      vi.useFakeTimers();
      const click = () => act(async () => { pressButton(container.querySelector<HTMLButtonElement>('.om-creation-submit-button')!); });
      await click();
      const notice = document.querySelector('.hf-toast-viewport')?.textContent;
      if (scenario === 'workspace') {
        expect(notice).toContain('Switch back to the original workspace');
        expect(notice).not.toContain('Refresh');
        return;
      }
      act(() => vi.advanceTimersByTime(600));
      await click();
      const retried = generate.mock.calls.slice(4);
      if (scenario === 'lost response') {
        expect(retried.map(([args]) => args)).toEqual(generate.mock.calls.slice(2, 4).map(([args]) => args));
      } else {
        expect(retried.map(([, owner]) => owner.binding.owner.user)).toEqual(scenario === 'mixed' ? ['first', 'first'] : ['second', 'second']);
        if (scenario === 'mixed') expect(notice).toContain('original account and workspace');
      }
    } finally { vi.useRealTimers(); capture.mockRestore(); }
  });
}
