import { useEffect } from 'react';
import type { CloudAccountSummary } from './cloudAccountTypes';

const RETURN_INTERVAL_MS = 1000;
const ACTIVATION_BURST_MS = 100;

export function useAccountReturn(
  enabled: boolean, state: CloudAccountSummary['state'] | undefined, cloud: boolean,
  recheckOnReturn: boolean | undefined,
  refresh: (billing?: boolean, coalesce?: boolean, knownGuest?: boolean, signal?: AbortSignal) => Promise<unknown>,
) {
  const authorizing = state === 'authorizing';
  useEffect(() => {
    // A session notice can temporarily remove the snapshot. Keep listening if verification fails.
    if (!enabled || (!authorizing && !(cloud && recheckOnReturn))) return;
    let reading = false;
    const readStatus = async () => {
      if (reading) return;
      reading = true;
      try { await refresh(); } finally { reading = false; }
    };
    let nextRead = 0;
    let burstUntil = 0;
    let trailing: ReturnType<typeof setTimeout> | undefined;
    let active: AbortController | undefined;
    const cancel = () => {
      burstUntil = 0;
      clearTimeout(trailing);
      active?.abort();
    };
    const check = () => {
      if (document.visibilityState !== 'visible') return;
      nextRead = Date.now() + RETURN_INTERVAL_MS;
      active = new AbortController();
      void refresh(true, false, false, active.signal);
    };
    const onReturn = () => {
      if (document.visibilityState !== 'visible') return cancel();
      if (authorizing) return void readStatus();
      const now = Date.now();
      // A single activation may deliver pageshow, visibilitychange and focus in any order.
      if (now < burstUntil) return;
      cancel();
      burstUntil = now + ACTIVATION_BURST_MS;
      if (now < nextRead) trailing = setTimeout(check, nextRead - now);
      else check();
    };
    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted) onReturn();
    };
    const timer = authorizing ? setInterval(readStatus, 1500) : undefined;
    window.addEventListener('focus', onReturn);
    document.addEventListener('visibilitychange', onReturn);
    window.addEventListener('pageshow', onPageShow);
    window.addEventListener('pagehide', cancel);
    return () => {
      clearInterval(timer);
      cancel();
      window.removeEventListener('focus', onReturn);
      document.removeEventListener('visibilitychange', onReturn);
      window.removeEventListener('pageshow', onPageShow);
      window.removeEventListener('pagehide', cancel);
    };
  }, [enabled, authorizing, cloud, recheckOnReturn, refresh]);
}
