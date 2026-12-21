import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

export type ChannelsWorkerReadiness = {
  gateway: string;
  lastReconcileAt: string | null;
  leasedChannels: number;
};

export function validateChannelsWorkerEncryptionKey(env: NodeJS.ProcessEnv = process.env): void {
  const raw = env.CHANNEL_CREDENTIAL_ENCRYPTION_KEY?.trim();
  const keyring = env.CHANNEL_CREDENTIAL_ENCRYPTION_KEYS?.trim();
  const secret = raw?.replace(/^v\d+:/, '');
  const hasKeyringEntry = keyring?.split(',').some((entry) => /^(?:v)?\d+:.{32,}$/.test(entry.trim())) || Boolean(keyring && /^\{/.test(keyring));
  if ((!secret || secret.length < 32) && !hasKeyringEntry) throw new Error('CHANNEL_CREDENTIAL_ENCRYPTION_KEY or CHANNEL_CREDENTIAL_ENCRYPTION_KEYS is required for worker-channels');
}

export type ChannelsWorkerOptions = {
  port?: number;
  host?: string;
  getReadiness?: () => ChannelsWorkerReadiness;
  checkHealth?: () => Promise<boolean> | boolean;
  releaseLeases?: () => Promise<void>;
  exitOnSignal?: boolean;
};

/** Lightweight Channels-only worker probe. It intentionally has no CloudBridge import. */
export function startChannelsWorker(options: ChannelsWorkerOptions = {}): {
  server: Server;
  ready: Promise<{ port: number }>;
  shutdown: () => Promise<void>;
} {
  const getState = options.getReadiness ?? (() => ({ gateway: 'ok', lastReconcileAt: null, leasedChannels: 0 }));
  const server = createServer((req, res) => {
    const path = (req.url ?? '').split('?')[0];
    if (path === '/healthz') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (path === '/readyz') {
      void Promise.resolve(options.checkHealth ? options.checkHealth() : true)
        .catch(() => false)
        .then((healthy) => {
          const channels = getState();
          const ok = healthy && channels.gateway !== 'degraded' && channels.gateway !== 'stopped';
          res.writeHead(ok ? 200 : 503, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok, status: ok ? 'ok' : 'degraded', channels }));
        });
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'NOT_FOUND' }));
  });

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    await options.releaseLeases?.().catch(() => {});
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };

  const handleSignal = () => {
    void shutdown().finally(() => {
      if (options.exitOnSignal) process.exit(0);
    });
  };
  process.once('SIGTERM', handleSignal);
  process.once('SIGINT', handleSignal);

  const port = options.port ?? Number(process.env.PORT ?? 4173);
  const host = options.host ?? '127.0.0.1';
  const ready = new Promise<{ port: number }>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      const addr = server.address() as AddressInfo | null;
      resolve({ port: addr?.port ?? port });
    });
  });

  return { server, ready, shutdown };
}

if (process.env.WORKER_ROLE === 'channels' && !process.env.CHANNELS_WORKER_MANUAL_START) {
  try {
    validateChannelsWorkerEncryptionKey();
    startChannelsWorker({ exitOnSignal: true });
  } catch (error) {
    console.error('[worker-channels] startup refused:', error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
