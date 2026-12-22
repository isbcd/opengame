import { browserRequest } from './diagnosticRequests';
import { useSyncExternalStore } from 'react';

let pending = 0;
const listeners = new Set<() => void>();

// Several account consumers can share one frame and a bounded gateway read. Keep
// the prompt paused until the last consumer publishes or discards its result.
export function pauseAutomaticOneTap(): () => void {
  if (++pending === 1) listeners.forEach(listener => listener());
  return () => {
    if (--pending === 0) listeners.forEach(listener => listener());
  };
}

export function isOneTapAccountCheckPending(): boolean {
  return pending > 0;
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function useOneTapAccountCheckPending(): boolean {
  return useSyncExternalStore(subscribe, isOneTapAccountCheckPending, () => false);
}

/** Only an explicit guest response allows an automatic credential exchange. */
export async function probeBrowserSession(signal?: AbortSignal) {
  const response = await browserRequest('/auth/session', {
    method: 'GET', credentials: 'same-origin', cache: 'no-store', ...(signal ? { signal } : {}),
  });
  if (response.status === 401) return 'unauthorized';
  if (!response.ok) return 'unknown';
  const data = await response.json().catch(() => null);
  if (data?.authenticated === true) return 'authenticated';
  return data?.authenticated === false ? 'guest' : 'unknown';
}
