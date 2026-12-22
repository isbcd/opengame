import { useEffect } from 'react';
import type { CloudAccountSummary } from './cloudAccountTypes';
import type { WorkspacePage } from './workspacePageRouting';

export function workspaceAccountOptions(page: WorkspacePage) {
  return { eager: false, recheckOnReturn: page.designScene === 'projects' || Boolean(page.designProject) };
}

export function useAccountReturn(
  enabled: boolean, state: CloudAccountSummary['state'] | undefined, cloud: boolean,
  recheckOnReturn: boolean | undefined, refresh: () => Promise<unknown>,
) {
  useEffect(() => {
    const authorizing = state === 'authorizing';
    if (!enabled || (!authorizing && !(cloud && recheckOnReturn))) return;
    // A missed session notice can make even a recently cached summary stale.
    let reading = false;
    const readStatus = async () => {
      if (reading) return;
      reading = true;
      try { await refresh(); } finally { reading = false; }
    };
    const onReturn = () => {
      if (document.visibilityState === 'visible') void readStatus();
    };
    const timer = authorizing ? setInterval(readStatus, 1500) : undefined;
    window.addEventListener('focus', onReturn);
    document.addEventListener('visibilitychange', onReturn);
    return () => {
      clearInterval(timer);
      window.removeEventListener('focus', onReturn);
      document.removeEventListener('visibilitychange', onReturn);
    };
  }, [enabled, state, cloud, recheckOnReturn, refresh]);
}
