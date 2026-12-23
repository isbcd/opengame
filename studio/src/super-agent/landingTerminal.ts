import { landingFlowId, landingRollout, outcomes, terminalPath, type AutoSend, type ReasonCode } from '../../../shared/landing-flow';
import { getGameFetch } from '../gameHostBoundary/api';
import { safeSessionStorage } from '../utils/safeStorage';

export function landingTerminal(id: string) {
  let rollout: ReturnType<typeof landingRollout>;
  let inspected = false;
  let settled = false;
  let waiting = false;
  const observe = (raw: unknown) => {
    inspected = true;
    rollout = landingRollout(raw);
  };
  function report(code: ReasonCode, auto: AutoSend = 'skipped') {
    if (settled || (inspected && !rollout) || (!rollout && code !== 'not_found' && code !== 'read_failed')) return;
    settled = true;
    // Keep the draft key local. Missing records have no operation reference, so
    // retain an independent delivery key across reloads of the same tab.
    const key = 'om:studio:landing-terminal:' + id;
    const storage = safeSessionStorage();
    let delivery = crypto.randomUUID() as string;
    try {
      const existing = storage?.getItem(key);
      if (existing === 'done') return;
      if (existing) delivery = existing;
      else storage?.setItem(key, delivery);
    } catch {
      // fail-open: Redis still deduplicates known operations without tab storage.
    }
    const body = JSON.stringify({ flow_id: landingFlowId, operation_ref: rollout?.operationRef ?? null,
      variant: rollout?.variant ?? null, reason: rollout?.reason ?? null, revision: rollout?.revision ?? null,
      result: outcomes[code], reason_code: code, auto_send: auto });
    const send = async () => getGameFetch()?.(terminalPath, {
      method: 'POST', keepalive: true, credentials: 'omit', referrerPolicy: 'no-referrer',
      headers: { 'Content-Type': 'application/json', ...(!rollout && { 'X-Flow-Delivery': delivery }) }, body,
    });
    void (async () => {
      // fail-open: retry once with the same delivery key on transport failure.
      let response = await send().catch(() => null);
      if (!response || response.status >= 500) response = await send();
      if (response?.ok) storage?.setItem(key, 'done');
    })().catch(() => console.warn('Landing outcome delivery could not be confirmed.'));
  }
  function sending() {
    const close = () => finish('unknown');
    const timer = window.setTimeout(close, 30_000);
    window.addEventListener('pagehide', close, { once: true });
    function finish(status: AutoSend) {
      window.clearTimeout(timer);
      window.removeEventListener('pagehide', close);
      report('ok', status);
    }
    return finish;
  }
  return { observe, report, sending,
    expectEditor() { waiting = true; },
    edited() { if (waiting) report('ok'); },
  };
}
