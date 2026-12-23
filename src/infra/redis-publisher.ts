import type { Redis } from 'ioredis';

// Probe once per 2–2.5 seconds per process. Jitter keeps replicas from polling in lockstep.
// Stop a burst after four reconnects if DNS still points to the old primary.
const ROLE_INTERVAL_MS = 2_000;
const ROLE_JITTER_MS = 500;
const ROLE_TIMEOUT_MS = 1_000;
const MAX_RECONNECTS = 4;
const COOLDOWN_MS = 60_000;

export function monitorPublisher(pub: Redis): () => void {
  let closed = false;
  let attempts = 0;
  let timer: NodeJS.Timeout;
  function schedule(delay = ROLE_INTERVAL_MS) {
    if (!closed) timer = setTimeout(check, delay + Math.random() * ROLE_JITTER_MS).unref();
  }
  async function check() {
    if (closed) return;
    if (pub.status !== 'ready') return schedule();
    const socket = pub.stream;
    const started = performance.now();
    // Keep at most one INFO in flight. Ignore late replies and connection errors.
    // fail-open: missing role evidence must never interrupt an otherwise healthy publisher.
    const info = await pub.info('replication').catch(() => undefined);
    if (closed) return;
    if (!info || performance.now() - started > ROLE_TIMEOUT_MS || socket !== pub.stream || pub.status !== 'ready') {
      return schedule();
    }
    if (/^role:master\r?$/m.test(info)) attempts = 0;
    if (!/^role:slave\r?$/m.test(info)) return schedule();
    // A replica can accept PUBLISH locally. It still relays messages from the new
    // primary, so leave the subscriber connected and restore only the publisher.
    pub.disconnect(true);
    attempts++;
    if (attempts === MAX_RECONNECTS) {
      attempts = 0;
      return schedule(COOLDOWN_MS);
    }
    schedule(ROLE_INTERVAL_MS * 2 ** attempts);
  }
  schedule();
  return () => {
    closed = true;
    clearTimeout(timer);
  };
}
