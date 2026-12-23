import { act } from 'react';
import { expect, it, vi, type Mock } from 'vitest';

export async function verifyMediaScreen(host: HTMLElement, request: Mock, edit: (text: string) => Promise<void>, keyboard = false) {
  const conflict = Object.assign(new Error('Changed'), { status: 409, code: 'DRAFT_OWNER_MISMATCH',
    current: { user: 'second', workspace: 'two', label: 'Second' } });
  const capture = vi.spyOn(await import('../chatOwner'), 'captureChatSubmission')
    .mockReturnValue({ binding: { owner: { user: 'first', workspace: 'one' } } });
  const screen = () => document.querySelector('.hf-toast-viewport')?.textContent ?? '';
  const retry = () => [...host.querySelectorAll<HTMLButtonElement>('.om-composer-submit-error button')].find(b => b.textContent === 'Retry');
  const submit = async (send: boolean, viaRetry = false) => {
    const owner = screen().includes('Second') ? 'second' : 'first';
    const before = request.mock.calls.length;
    await act(async () => {
      if (viaRetry) retry()!.click();
      else if (keyboard) host.querySelector('textarea')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true }));
      else host.querySelector<HTMLButtonElement>('.om-creation-submit-button')!.click();
    });
    expect(request.mock.calls.slice(before).map(([, bound]) => bound.binding.owner.user)).toEqual(send ? [owner] : []);
  };
  try {
    const late = Promise.withResolvers<never>();
    request.mockImplementationOnce(() => late.promise).mockRejectedValueOnce(Object.assign(new Error('Busy'), { status: 503, applied: false }));
    await submit(true);
    await edit('Edited');
    await act(async () => late.reject(conflict));
    expect(screen()).not.toContain('Second');
    expect(retry()).toBeUndefined();
    await edit('Original');
    await submit(false);
    expect(screen()).toContain('Second');
    await act(async () => document.querySelector<HTMLButtonElement>('.hf-toast-viewport [aria-label="Dismiss notification"]')!.click());
    expect(screen()).not.toContain('Second');
    expect(retry()).toBeUndefined();
    await submit(false);
    expect(screen()).toContain('Second');
    await edit('');
    await edit('Original');
    expect(screen()).not.toContain('Second');
    await submit(false);
    expect(screen()).toContain('Second');
    await submit(true, Boolean(retry()));
    expect(screen()).toContain('Second');
    await submit(true);
    expect(screen()).not.toContain('Second');
  } finally { capture.mockRestore(); }
}

export function registerMusicScreenTests(
  container: () => HTMLElement,
  assetRequestMock: Mock,
  render: (prompt: string) => Promise<{ getDraft: () => { prompt: string }; onCreated: unknown }>,
) {
  it.each([false, true])('requires a visible music confirmation with keyboard=%s', async keyboard => {
    const host = container();
    await render('Original');
    await verifyMediaScreen(host, assetRequestMock, async text => {
      await act(async () => {
        const input = host.querySelector('textarea')!;
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, text);
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
    }, keyboard);
  });

  it('binds audio generation to the click and keeps the draft through a workspace conflict', async () => {
    const submission = { binding: { owner: { user: 'first', workspace: 'shared' } } };
    const { getDraft, onCreated } = await render('piano');
    const capture = vi.spyOn(await import('../chatOwner'), 'captureChatSubmission').mockReturnValue(submission);
    assetRequestMock.mockRejectedValueOnce(Object.assign(new Error('Conflict'), { status: 409, code: 'DRAFT_WORKSPACE_MISMATCH',
      current: { user: 'first', workspace: 'other', label: 'First' } }));
    await act(async () => container().querySelector<HTMLButtonElement>('.om-creation-submit-button')!.click());
    expect(capture).toHaveBeenCalledOnce();
    expect(assetRequestMock.mock.calls.at(-1)?.[1]).toBe(submission);
    expect(getDraft().prompt).toBe('piano');
    expect(onCreated).not.toHaveBeenCalled();
  });
}
