import { useEffect, useRef } from 'react';
import type { CloudAccountSummary } from './cloudAccountTypes';

const ACTIVATION_BURST_MS = 100;
export type ReturnCheck = { controller: AbortController; repeat: boolean };

// The workspace can be replaced when navigation crosses editor shells.
let resumeOnMount = false;

export function useAccountReturn(
  enabled: boolean, state: CloudAccountSummary['state'] | undefined, cloud: boolean,
  recheckOnReturn: boolean | undefined,
  refresh: (billing?: boolean, coalesce?: boolean, knownGuest?: boolean, check?: ReturnCheck) => Promise<unknown>,
) {
  const authorizing = state === 'authorizing';
  const active = useRef<ReturnCheck | null>(null);

  // Changing routes can detach the listeners without retiring the account consumer.
  // Keep its running check and any requested follow-up alive across that transition.
  useEffect(() => () => {
    if (!active.current) return;
    resumeOnMount = true;
    active.current.controller.abort();
    active.current = null;
  }, [enabled, cloud, authorizing, refresh]);

  useEffect(() => {
    if (!enabled || (!authorizing && !(cloud && recheckOnReturn))) return;
    let reading = false;
    const readStatus = async () => {
      if (reading) return;
      reading = true;
      try { await refresh(); } finally { reading = false; }
    };
    const check = async () => {
      if (active.current) {
        active.current.repeat = true;
        return;
      }
      resumeOnMount = false;
      const run = { controller: new AbortController(), repeat: false };
      active.current = run;
      try {
        do {
          run.repeat = false;
          await refresh(true, false, false, run);
        } while (run.repeat && !run.controller.signal.aborted && document.visibilityState === 'visible');
      } finally {
        if (active.current === run) active.current = null;
      }
    };
    // Different browser events can describe the same activation. A second
    // focus, even in the same millisecond, is a new request for verification.
    const events = new Set<string>();
    let burstUntil = 0;
    const leave = () => {
      events.clear();
      if (active.current) active.current.repeat = true;
    };
    const onReturn = (event: Event) => {
      if (document.visibilityState !== 'visible') return leave();
      if (authorizing) return void readStatus();
      const now = Date.now();
      if (now >= burstUntil || events.has(event.type)) events.clear();
      events.add(event.type);
      if (events.size > 1) return;
      burstUntil = now + ACTIVATION_BURST_MS;
      void check();
    };
    const onPageShow = (event: PageTransitionEvent) => {
      if (event.persisted) onReturn(event);
    };
    if (!authorizing && resumeOnMount && document.visibilityState === 'visible') void check();
    const timer = authorizing ? setInterval(readStatus, 1500) : undefined;
    window.addEventListener('focus', onReturn);
    document.addEventListener('visibilitychange', onReturn);
    window.addEventListener('pageshow', onPageShow);
    window.addEventListener('pagehide', leave);
    window.addEventListener('online', onReturn);
    return () => {
      clearInterval(timer);
      window.removeEventListener('focus', onReturn);
      document.removeEventListener('visibilitychange', onReturn);
      window.removeEventListener('pageshow', onPageShow);
      window.removeEventListener('pagehide', leave);
      window.removeEventListener('online', onReturn);
    };
  }, [enabled, authorizing, cloud, recheckOnReturn, refresh]);
}
