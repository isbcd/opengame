import { act, type ComponentProps } from 'react';
import type { Root } from 'react-dom/client';
import { expect, it, vi, type Mock } from 'vitest';
import type { Model, ProviderState } from '../../../../shared/gateway';
import { AssetComposer } from '../AssetComposer';

export function registerBatchSubmissionTests(fixture: () => {
  root: Root; container: HTMLDivElement; props: ComponentProps<typeof AssetComposer>; generate: Mock; unifiedCloudProvider: ProviderState;
}) {
  it.each(['image', 'video'] as const)('binds a parallel %s batch once and retries only the rejected items', async modality => {
    const { root, container, props, generate, unifiedCloudProvider } = fixture();
    const { mediaEditorDestination } = await import('../creativeStudios');
    const original = { binding: { owner: { user: 'first', workspace: 'shared' } } };
    const capture = vi.spyOn(await import('../chatOwner'), 'captureChatSubmission').mockReturnValue(original);
    const selected: Model = { id: 'opendesign:fixture', provider: 'opendesign', modelId: 'fixture', label: 'Fixture',
      modality, mode: modality === 'video' ? 'text-to-video' : 'text-to-image', source: 'live' };
    const onError = vi.fn();
    const onCreated = vi.fn();
    generate.mockReset().mockResolvedValue({ job: { id: 'new' } })
      .mockResolvedValueOnce({ job: { id: 'first' } })
      .mockRejectedValueOnce(Object.assign(new Error('Busy'), { status: 500 }))
      .mockRejectedValueOnce(Object.assign(new Error('Account'), { status: 409, code: 'DRAFT_OWNER_MISMATCH',
        current: { user: 'second', workspace: 'shared', label: 'Second' } }));
    try {
      await act(async () => root.render(<AssetComposer {...props} onCreated={onCreated} onError={onError}
        draft={{ modality, prompt: 'Keep the scene', batchCount: 4, references: [] }}
        studio={{ catalog: { catalog: { models: [selected], status: { routes: {}, providers: [unifiedCloudProvider], agents: [], capabilities: [] } }, failed: false, retry: vi.fn() },
          chooseModel: vi.fn(), remember: vi.fn(), destination: mediaEditorDestination(modality === 'video' ? 'text-to-video' : 'text-to-image', selected.id) }} />));
      const click = () => act(async () => container.querySelector<HTMLButtonElement>('.om-creation-submit-button')!.click());
      await click();
      expect(generate).toHaveBeenCalledTimes(4);
      expect(capture).toHaveBeenCalledOnce();
      expect(generate.mock.calls.every(([, bound]) => bound === original)).toBe(true);
      expect(onError).toHaveBeenCalledWith(expect.stringContaining('charge its credits'), 'feedback');
      expect(onCreated).toHaveBeenCalledTimes(2);
      await click();
      expect(generate).toHaveBeenCalledTimes(6);
      expect(generate.mock.calls.slice(4).map(([, bound]) => bound.binding.owner.user)).toEqual(['second', 'second']);
      expect(onCreated).toHaveBeenCalledTimes(4);
    } finally { capture.mockRestore(); }
  });
}
