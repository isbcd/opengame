/** The document sets this once. Provider responses, query parameters and drafts never select the API. */
function readHostedPopupOrigin() {
  if (typeof document === 'undefined' || window.top !== window) return null;
  const value = document.head.querySelector('meta[name="openmotion-auth"]')?.getAttribute('data-hosted-popup-origin');
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.origin === value && url.origin !== window.location.origin ? value : null;
  } catch {
    return null;
  }
}

export const hostedPopupApi = readHostedPopupOrigin();
const key = 'om.hosted-popup.owner.v1';
let cancelLocal: (() => void) | undefined;
const listeners = new Set<() => void>();

export function hostedPopupPending(): boolean {
  if (!hostedPopupApi) return false;
  if (cancelLocal) return true;
  try {
    return Number(localStorage.getItem(key)?.split(':')[0]) > Date.now();
  } catch {
    return false;
  }
}

export function subscribeHostedPopup(change: () => void) {
  if (!hostedPopupApi) return () => {};
  listeners.add(change);
  const storage = (event: StorageEvent) => { if (event.key === key) change(); };
  window.addEventListener('storage', storage);
  return () => {
    listeners.delete(change);
    window.removeEventListener('storage', storage);
  };
}

export function cancelHostedPopup() {
  cancelLocal?.();
  if (hostedPopupApi) {
    try { localStorage.removeItem(key); } catch { /* The owner also checks its account before publishing. */ }
  }
}

/** Store only an expiring random ownership marker. A newer tab supersedes an older popup. */
export function claimHostedPopup(cancel: () => void, signal: AbortSignal) {
  cancelLocal?.();
  const marker = String(Date.now() + 10 * 60_000) + ':' + crypto.randomUUID();
  localStorage.setItem(key, marker);
  cancelLocal = cancel;
  const current = () => !signal.aborted && localStorage.getItem(key) === marker;
  const storage = (event: StorageEvent) => {
    if (!current() || (event.newValue && (event.key === 'om_od_silent_signin_opt_out' ||
        event.key === 'ogsd.logoutPending.v1' || (event.key === 'om:account-switch-pending' && event.newValue.includes('"via":"switch"'))))) cancel();
  };
  window.addEventListener('storage', storage);
  window.addEventListener('pagehide', cancel);
  signal.addEventListener('abort', () => {
    window.removeEventListener('storage', storage);
    window.removeEventListener('pagehide', cancel);
    if (cancelLocal === cancel) cancelLocal = undefined;
    if (localStorage.getItem(key) === marker) localStorage.removeItem(key);
    listeners.forEach(change => change());
  }, { once: true });
  listeners.forEach(change => change());
  return current;
}
