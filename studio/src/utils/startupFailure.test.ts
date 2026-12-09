// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { showStartupFailure } from './startupFailure';

function bootShell() {
  document.body.innerHTML = '<div id="root"><div class="motion-loading" role="status"><span class="motion-loading-mark"></span><span class="motion-loading-label">Loading</span></div></div>';
  return document.querySelector<HTMLElement>('#root > .motion-loading')!;
}

afterEach(() => document.body.replaceChildren());

describe('startup failure recovery', () => {
  it('ends the static loading state and exposes a localized, keyboard-operable reload action', () => {
    const shell = bootShell();
    const reload = vi.fn();
    showStartupFailure(shell, 'zh-CN', reload);

    expect(shell.getAttribute('role')).toBe('alert');
    expect(shell.querySelector('.motion-loading-mark')).toBeNull();
    const retry = shell.querySelector('a')!;
    expect(retry.textContent).toBe('加载失败 · 点击重新加载');
    expect(retry.href).toBe(window.location.href);
    retry.click();
    expect(reload).toHaveBeenCalledOnce();
  });

  it('does not replace a newer loading boundary after the original shell is detached', () => {
    const original = bootShell();
    const replacement = original.cloneNode(true) as HTMLElement;
    original.replaceWith(replacement);
    showStartupFailure(original, 'en', vi.fn());
    expect(replacement.getAttribute('role')).toBe('status');
    expect(replacement.querySelector('.motion-loading-mark')).not.toBeNull();
  });
});
