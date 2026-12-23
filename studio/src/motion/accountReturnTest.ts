import { vi } from 'vitest';

/** Exercise the paired return listeners without broadcasting to unrelated global subscribers. */
export function observeAccountReturn() {
  const browser = vi.spyOn(window, 'addEventListener');
  const page = vi.spyOn(document, 'addEventListener');
  return (event: 'focus' | 'visibilitychange' = 'focus') => {
    const registrations = event === 'focus' ? browser.mock.calls : page.mock.calls;
    const [, listener] = registrations.findLast(([name, handler]) =>
      name === event && browser.mock.calls.some(([type, fn]) => type === 'focus' && handler === fn)
        && page.mock.calls.some(([type, fn]) => type === 'visibilitychange' && handler === fn),
    ) ?? [];
    if (typeof listener !== 'function') throw new Error('Missing account return listener');
    listener(new Event(event));
  };
}
