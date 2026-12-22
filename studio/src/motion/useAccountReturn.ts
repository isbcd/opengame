import { useEffect } from 'react';
import type { CloudAccountSummary } from './cloudAccountTypes';
import { hasAccountHistory } from './confirmedAccount';

const RETURN_INTERVAL_MS = 1000;

export function useAccountReturn(
  enabled: boolean, state: CloudAccountSummary['state'] | undefined, cloud: boolean,
  recheckOnReturn: boolean | undefined, refresh: () => Promise<unknown>,
) {
  useEffect(() => {
    const authorizing = state === 'authorizing';
    if (!enabled || (!authorizing && !(cloud && recheckOnReturn && state && hasAccountHistory()))) return;
    // A missed session notice can make even a recently cached summary stale.
    let reading = false;
    const readStatus = async () => {
      if (reading) return;
      reading = true;
      try { await refresh(); } finally { reading = false; }
    };
    let nextRead = 0;
    let trailing: ReturnType<typeof setTimeout> | undefined;
    const onReturn = () => {
      if (document.visibilityState !== 'visible' || reading) return;
      // Check immediately, then verify once more if focus bounced through the preview.
      if (!authorizing) {
        clearTimeout(trailing);
        const now = Date.now();
        if (now < nextRead) {
          trailing = setTimeout(onReturn, nextRead - now);
          return;
        }
        nextRead = now + RETURN_INTERVAL_MS;
      }
      void readStatus();
    };
    const timer = authorizing ? setInterval(readStatus, 1500) : undefined;
    window.addEventListener('focus', onReturn);
    document.addEventListener('visibilitychange', onReturn);
    return () => {
      clearInterval(timer);
      clearTimeout(trailing);
      window.removeEventListener('focus', onReturn);
      document.removeEventListener('visibilitychange', onReturn);
    };
  }, [enabled, state, cloud, recheckOnReturn, refresh]);
}
