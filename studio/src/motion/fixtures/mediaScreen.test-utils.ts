import { act } from 'react';
import { expect, it, vi, type Mock } from 'vitest';

export function pressButton(button: HTMLButtonElement, detail = 1, pointerType = 'mouse') {
  button.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType }));
  button.dispatchEvent(new MouseEvent('click', { bubbles: true, detail }));
}

export async function verifyClickOnly(host: HTMLElement, request: Mock, retry = false, held?: 'pointer' | 'key' | 'cancel') {
  const capture = vi.spyOn(await import('../chatOwner'), 'captureChatSubmission')
    .mockReturnValue({ binding: { owner: { user: 'first', workspace: 'one' } } });
  request.mockRejectedValueOnce(Object.assign(new Error('Changed'), { status: 409, code: 'DRAFT_OWNER_MISMATCH',
    current: { user: 'second', workspace: 'two', label: 'Second' } }));
  vi.useFakeTimers();
  try {
    const generate = host.querySelector<HTMLButtonElement>('.om-creation-submit-button')!;
    await act(async () => generate.click());
    expect(document.querySelector('.hf-toast-viewport')?.textContent).toContain('Second');
    const button = retry ? host.querySelector<HTMLButtonElement>('.om-composer-submit-error button')! : generate;
    act(() => {
      vi.advanceTimersToNextFrame();
      vi.advanceTimersToNextFrame();
      vi.advanceTimersByTime(200);
    });
    if (held) {
      await act(async () => {
        if (held === 'pointer') button.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
        else button.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true }));
        vi.advanceTimersByTime(140);
        if (held === 'pointer') {
          button.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
          button.click();
        } else if (held === 'key') pressButton(button);
        else button.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
        vi.advanceTimersByTime(370);
        if (held === 'pointer') button.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
        if (held === 'key') button.click();
      });
      expect(request).toHaveBeenCalledTimes(1);
      await act(async () => button.click());
      expect(request.mock.calls.map(([, bound]) => bound.binding.owner.user)).toEqual(['first', 'second']);
      return;
    }
    act(() => {
      vi.advanceTimersByTime(299);
    });
    await act(async () => button.click());
    expect(request).toHaveBeenCalledTimes(1);
    const queued = new MouseEvent('click', { bubbles: true });
    Object.defineProperty(queued, 'timeStamp', { value: performance.now() });
    act(() => vi.advanceTimersByTime(1));
    await act(async () => { button.dispatchEvent(queued); });
    await act(async () => { button.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 2 })); });
    expect(request).toHaveBeenCalledTimes(1);
    await act(async () => button.click());
    expect(request.mock.calls.map(([, bound]) => bound.binding.owner.user)).toEqual(['first', 'second']);
    expect(request.mock.calls[1][1].binding.owner.workspace).toBe('two');
  } finally { vi.useRealTimers(); capture.mockRestore(); }
}

export async function verifyMediaScreen(host: HTMLElement, request: Mock, edit: (text: string) => Promise<void>, keyboard = false) {
  const conflict = Object.assign(new Error('Changed'), { status: 409, code: 'DRAFT_OWNER_MISMATCH',
    current: { user: 'second', workspace: 'two', label: 'Second' } });
  const capture = vi.spyOn(await import('../chatOwner'), 'captureChatSubmission')
    .mockReturnValue({ binding: { owner: { user: 'first', workspace: 'one' } } });
  const screen = () => document.querySelector('.hf-toast-viewport')?.textContent ?? '';
  const retry = () => [...host.querySelectorAll<HTMLButtonElement>('.om-composer-submit-error button')].find(b => b.textContent === 'Retry');
  const generate = () => host.querySelector<HTMLButtonElement>('.om-creation-submit-button')!;
  const submit = async (send: boolean, viaRetry = false, detail = 1, repeat = false, touch = false) => {
    const owner = screen().includes('Second') ? 'second' : 'first';
    const before = request.mock.calls.length;
    await act(async () => {
      if (viaRetry) pressButton(retry()!, detail);
      else if (keyboard) host.querySelector('textarea')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true, repeat }));
      else pressButton(generate(), detail, touch ? 'touch' : 'mouse');
    });
    expect(request.mock.calls.slice(before).map(([, bound]) => bound.binding.owner.user)).toEqual(send ? [owner] : []);
  };
  vi.useFakeTimers();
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
    // A double or triple click may arrive before the portal's first paint.
    await submit(false, false, 2);
    await submit(false, false, 3);
    await submit(false, false, 1, true, true);
    act(() => {
      vi.advanceTimersToNextFrame();
      vi.advanceTimersToNextFrame();
      vi.advanceTimersByTime(499);
    });
    const before = request.mock.calls.length;
    await submit(false, Boolean(retry()));
    const button = generate();
    await act(async () => { button.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })); });
    act(() => vi.advanceTimersByTime(1));
    await act(async () => {
      button.dispatchEvent(new KeyboardEvent('keydown', { key: 'Shift', bubbles: true }));
      button.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
    });
    expect(request).toHaveBeenCalledTimes(before);
    // The browser can deliver a queued press after the deadline even though it started earlier.
    await act(async () => {
      const delayed = new PointerEvent('pointerdown', { bubbles: true });
      Object.defineProperty(delayed, 'timeStamp', { value: performance.now() - 1 });
      button.dispatchEvent(delayed);
      button.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
    });
    expect(request).toHaveBeenCalledTimes(before);
    await act(async () => {
      button.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', repeat: true, bubbles: true }));
      button.click();
    });
    expect(request).toHaveBeenCalledTimes(before);
    // A held key or a multi-click is not a new press even after the guard expires.
    await submit(false, false, 2, true);
    await submit(false, false, 3, true);
    expect(screen()).toContain('Second');
    await submit(true, Boolean(retry()));
    expect(screen()).toContain('Second');
    await submit(false);
    act(() => vi.advanceTimersByTime(600));
    await submit(true, false, 1, false, true);
    expect(screen()).not.toContain('Second');
  } finally { vi.useRealTimers(); capture.mockRestore(); }
}

export function registerMusicScreenTests(
  container: () => HTMLElement,
  assetRequestMock: Mock,
  render: (prompt: string) => Promise<{ getDraft: () => { prompt: string }; onCreated: unknown }>,
) {
  it('accepts a standalone click for music after the confirmation interval', async () => {
    await render('Original');
    await verifyClickOnly(container(), assetRequestMock);
  });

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
