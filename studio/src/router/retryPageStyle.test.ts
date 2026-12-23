// @vitest-environment happy-dom
import { expect, it, vi } from 'vitest';
import { retryPageStyle } from './retryPageStyle';

it.each(['load', 'error'])('shares a single retry across concurrent and late consumers on %s', async outcome => {
  const link = document.createElement('link');
  link.rel = 'stylesheet';
  link.href = '/shared.css';
  link.setAttribute('nonce', 'original');
  const fragment = document.createDocumentFragment();
  fragment.appendChild(link);
  vi.stubGlobal('document', fragment);
  const reason = new Error('Unable to preload CSS for ' + link.href);
  const seen: Record<string, unknown> = {};
  const open = () => retryPageStyle([[{ status: 'rejected', reason }], seen]);
  const select = () => document.querySelector<HTMLLinkElement>('link[href="/shared.css"]')!;
  try {
    const first = open();
    const retry = select();
    expect(retry).not.toBe(link);
    expect(retry.nonce).toBe(link.nonce);
    const second = open();
    expect(select()).toBe(retry);
    retry.dispatchEvent(new Event(outcome));
    const results = await Promise.allSettled([first, second, open()]);
    expect(results.map(result => result.status)).toEqual(Array(3).fill(outcome === 'load' ? 'fulfilled' : 'rejected'));
    expect(select()).toBe(retry);
    expect(seen[link.href]).toBe(outcome === 'load' ? true : undefined);
  } finally {
    vi.unstubAllGlobals();
  }
});
