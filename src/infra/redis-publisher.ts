import type { Redis } from 'ioredis';
import { createLogger } from './logger.ts';

// One INFO every 2–2.5 seconds per bus. Spread probes across processes.
const ROLE_INTERVAL_MS = 2_000;
const ROLE_JITTER_MS = 500;
const ROLE_TIMEOUT_MS = 1_000;
const MAX_RECONNECTS = 4;
const COOLDOWN_MS = 60_000;

function isolatedSubscriber(pub: Redis, sub: Redis, info: string): boolean {
  // A healthy replica relays the primary's publications. Preserve that subscription.
  // Only repair a different TCP endpoint when this primary explicitly has no replicas.
  const a = pub.stream, b = sub.stream;
  return sub.status === 'ready' && /^connected_slaves:0\r?$/m.test(info) &&
    Boolean(a?.remoteAddress && b?.remoteAddress) &&
    (a.remoteAddress !== b.remoteAddress || a.remotePort !== b.remotePort);
}

export function monitorPublisher(pub: Redis, sub?: Redis): () => void {
  let closed = false;
  let attempts = 0;
  let warned = false;
  let timer: NodeJS.Timeout;
  let pending: { socket: Redis['stream'] } | undefined;
  let stopProbe: (() => void) | undefined;

  function schedule(delay = ROLE_INTERVAL_MS) {
    if (!closed) timer = setTimeout(check, delay + Math.random() * ROLE_JITTER_MS).unref();
  }

  function reconnect(client: Redis) {
    client.disconnect(true);
    if (++attempts === MAX_RECONNECTS) {
      attempts = 0;
      return schedule(COOLDOWN_MS);
    }
    schedule(ROLE_INTERVAL_MS * 2 ** attempts);
  }

  async function check() {
    if (closed) return;
    const socket = pub.stream;
    // A timed-out command remains in ioredis until answered or disconnected.
    // Let transport errors drive reconnects. Never stack INFO on that socket.
    if (pub.status !== 'ready' || (pending && pending.socket === socket)) return schedule();
    const probe = { socket };
    pending = probe;
    const deadline = Promise.withResolvers<void>();
    stopProbe = deadline.resolve;
    const timeout = setTimeout(deadline.resolve, ROLE_TIMEOUT_MS).unref();
    // fail-open: log below once per failure streak. Missing role evidence is not a demotion.
    const response = pub.info('replication').catch(() => '').finally(() => {
      if (pending === probe) pending = undefined;
    });
    const info = await Promise.race([response, deadline.promise]);
    clearTimeout(timeout);
    stopProbe = undefined;
    if (closed) return;
    if (!info || socket !== pub.stream || pub.status !== 'ready') {
      if (!info && !warned) {
        warned = true;
        createLogger().warn('Redis publisher role probe timed out or failed');
      }
      return schedule();
    }
    warned = false;
    if (/^role:slave\r?$/m.test(info)) return reconnect(pub);
    if (/^role:master\r?$/m.test(info)) {
      if (sub && isolatedSubscriber(pub, sub, info)) return reconnect(sub);
      attempts = 0;
    }
    schedule();
  }

  schedule();
  return () => {
    closed = true;
    clearTimeout(timer);
    stopProbe?.();
  };
}

export async function closeBusConnection(client: Redis): Promise<void> {
  const deadline = Promise.withResolvers<void>();
  const timer = setTimeout(() => {
    client.disconnect();
    deadline.resolve();
  }, ROLE_TIMEOUT_MS);
  try {
    await Promise.race([client.quit(), deadline.promise]);
  } finally {
    clearTimeout(timer);
  }
}
