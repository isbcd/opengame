import { browserRequest } from './diagnosticRequests';

export function isDocumentHidden(): boolean {
  try {
    return typeof document !== 'undefined' && document.visibilityState === 'hidden';
  } catch {
    // fail-open: unavailable Page Visibility API keeps the existing visible-document fallback.
    return false;
  }
}

export function waitForPickerReturn(signal: AbortSignal, expiresAt: number): Promise<void> {
  return new Promise(resolve => {
    const finish = () => {
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', onChange);
      signal.removeEventListener('abort', finish);
      resolve();
    };
    const onChange = () => { if (!isDocumentHidden()) finish(); };
    const timer = window.setTimeout(finish, expiresAt - Date.now());
    document.addEventListener('visibilitychange', onChange);
    signal.addEventListener('abort', finish, { once: true });
  });
}

export async function confirmGuestSession(signal: AbortSignal): Promise<boolean> {
  const response = await browserRequest('/auth/session', { credentials: 'same-origin', cache: 'no-store', signal });
  return response.ok && (await response.json())?.authenticated === false;
}
