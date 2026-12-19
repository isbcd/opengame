import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { CreateBucketCommand } from '@aws-sdk/client-s3';
import { serve } from '@hono/node-server';
import { Client, Pool } from 'pg';
import { amr, digest } from '../server/cloud/auth/amr.ts';
import { sessionCookie } from '../server/cloud/auth/session.ts';
import { cloudApp } from '../server/cloud/routes/index.ts';
import { storage } from '../server/cloud/storage/index.ts';
import { migrate } from '../server/db/migrate.ts';
import { cloudPrefix, workspaceHeader } from '../shared/cloud-contracts.ts';
import {
  DEV_BROWSER_COOKIE_NAME,
  createSyntheticAmrApp,
  defaultLocalShellState,
  parseDevPlatformArgs,
} from './dev-platform/shell-middleware.ts';
import { startPlatformViteServer } from './dev-platform/vite-config.ts';

const repoRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));

interface DisposableInfra {
  databaseUrl: string;
  redisUrl: string;
  s3Endpoint: string;
  s3Bucket: string;
  s3Region: string;
  s3AccessKey: string;
  s3SecretKey: string;
  cleanup: () => void;
}

function getFreePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const srv = createNetServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const address = srv.address();
      if (!address || typeof address === 'string') {
        srv.close(() => reject(new Error('Failed to allocate loopback port')));
        return;
      }
      const { port } = address;
      srv.close(err => (err ? reject(err) : resolvePort(port)));
    });
  });
}

function ensureDevRuntimeInstalled() {
  const devRuntimeEntry = resolve(
    repoRoot,
    'packages/opentv/node_modules/@opendesignai/dev-runtime/dist/vite.js',
  );
  if (existsSync(devRuntimeEntry)) return;
  console.log('[dev:platform] Installing packages/opentv dev-runtime dependencies...');
  const result = spawnSync('npm', ['ci', '--no-audit', '--no-fund'], {
    cwd: resolve(repoRoot, 'packages/opentv'),
    stdio: 'inherit',
  });
  if (result.status !== 0) {
    throw new Error('Failed to install packages/opentv dependencies. Run `cd packages/opentv && npm ci`.');
  }
}

function dockerRun(args: string[]) {
  return execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function removeContainers(names: string[]) {
  for (const name of names) {
    try {
      execFileSync('docker', ['rm', '-f', name], { stdio: 'ignore' });
    } catch {
      // fail-open: container may already be stopped or removed.
    }
  }
}

async function waitForPostgres(databaseUrl: string, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const client = new Client({ connectionString: databaseUrl, connectionTimeoutMillis: 1500 });
    try {
      await client.connect();
      await client.query('SELECT 1');
      await client.end();
      return;
    } catch {
      // fail-open: retry until disposable Postgres finishes booting.
      try {
        await client.end();
      } catch {
        // fail-open: ignore close error on failed connection.
      }
      await delay(300);
    }
  }
  throw new Error('Timed out waiting for disposable PostgreSQL container');
}

function loopbackRequest(
  url: string,
  options: { method?: string; headers?: Record<string, string>; body?: string; timeoutMs?: number } = {},
): Promise<{ status: number; body: string }> {
  return new Promise((resolveResponse, reject) => {
    const req = httpRequest(
      url,
      {
        method: options.method ?? 'GET',
        headers: options.headers,
        timeout: options.timeoutMs ?? 5000,
      },
      res => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          resolveResponse({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('timeout', () => req.destroy(new Error('Request timed out')));
    req.on('error', reject);
    if (options.body) req.write(options.body);
    req.end();
  });
}

async function waitForMinio(endpoint: string, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await loopbackRequest(`${endpoint}/minio/health/live`, { timeoutMs: 1000 });
      if (res.status >= 200 && res.status < 300) return;
    } catch {
      // fail-open: retry until disposable MinIO finishes booting.
    }
    await delay(300);
  }
  throw new Error('Timed out waiting for disposable MinIO container');
}

async function startDisposableDockerInfra(webPort: number): Promise<DisposableInfra> {
  const runId = `${process.pid}-${randomBytes(3).toString('hex')}`;
  const [pgPort, redisPort, minioPort] = await Promise.all([
    getFreePort(),
    getFreePort(),
    getFreePort(),
  ]);

  const pgName = `opentv-dev-pg-${runId}`;
  const redisName = `opentv-dev-redis-${runId}`;
  const minioName = `opentv-dev-minio-${runId}`;
  const containerNames = [pgName, redisName, minioName];

  const pgPass = randomBytes(12).toString('hex');
  const minioUser = 'opentvdev';
  const minioPass = randomBytes(12).toString('hex');
  const s3Bucket = 'opentv-local-dev';
  const s3Region = 'us-east-1';

  console.log('[dev:platform] Starting disposable PostgreSQL 16, Redis 7, and MinIO containers...');
  try {
    dockerRun([
      'run', '-d', '--rm', '--network', 'bridge', '--name', pgName,
      '-e', 'POSTGRES_USER=opentv',
      '-e', `POSTGRES_PASSWORD=${pgPass}`,
      '-e', 'POSTGRES_DB=opentv',
      '-p', `127.0.0.1:${pgPort}:5432`,
      'postgres:16-alpine',
    ]);
    dockerRun([
      'run', '-d', '--rm', '--network', 'bridge', '--name', redisName,
      '-p', `127.0.0.1:${redisPort}:6379`,
      'redis:7-alpine',
    ]);
    dockerRun([
      'run', '-d', '--rm', '--network', 'bridge', '--name', minioName,
      '-e', `MINIO_ROOT_USER=${minioUser}`,
      '-e', `MINIO_ROOT_PASSWORD=${minioPass}`,
      '-e', `MINIO_API_CORS_ALLOW_ORIGIN=http://127.0.0.1:${webPort},http://localhost:${webPort}`,
      '-p', `127.0.0.1:${minioPort}:9000`,
      'quay.io/minio/minio:latest', 'server', '/data',
    ]);
  } catch (error) {
    removeContainers(containerNames);
    throw error;
  }

  const databaseUrl = `postgres://opentv:${pgPass}@127.0.0.1:${pgPort}/opentv`;
  const redisUrl = `redis://127.0.0.1:${redisPort}`;
  const s3Endpoint = `http://127.0.0.1:${minioPort}`;

  try {
    await Promise.all([waitForPostgres(databaseUrl), waitForMinio(s3Endpoint)]);
  } catch (error) {
    removeContainers(containerNames);
    throw error;
  }

  return {
    databaseUrl,
    redisUrl,
    s3Endpoint,
    s3Bucket,
    s3Region,
    s3AccessKey: minioUser,
    s3SecretKey: minioPass,
    cleanup: () => removeContainers(containerNames),
  };
}

function readExternalInfra(env: NodeJS.ProcessEnv): DisposableInfra {
  const databaseUrl = env.DATABASE_URL;
  const redisUrl = env.REDIS_URL;
  const s3Endpoint = env.S3_ENDPOINT;
  if (!databaseUrl || !redisUrl || !s3Endpoint) {
    throw new Error('--no-docker requires DATABASE_URL (selecting /opentv), REDIS_URL, and S3_ENDPOINT');
  }
  return {
    databaseUrl,
    redisUrl,
    s3Endpoint,
    s3Bucket: env.S3_BUCKET || 'opentv-local-dev',
    s3Region: env.S3_REGION || 'us-east-1',
    s3AccessKey: env.AWS_ACCESS_KEY_ID || env.MINIO_ROOT_USER || 'minioadmin',
    s3SecretKey: env.AWS_SECRET_ACCESS_KEY || env.MINIO_ROOT_PASSWORD || 'minioadmin',
    cleanup: () => {},
  };
}

function printUsage() {
  console.log(`Usage: npm run dev:platform -- [options]

Options:
  --port <port>   Loopback port for the Vite platform shell (default: 18747)
  --no-docker     Reuse existing DATABASE_URL, REDIS_URL, and S3_ENDPOINT instead of Docker
  --no-seed       Skip creating the initial sample project
  --help, -h      Show this help message`);
}

async function startNodeServer(app: { fetch: (req: Request) => Response | Promise<Response> }, port: number) {
  return new Promise<ReturnType<typeof serve>>(resolveServer => {
    const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port }, () => resolveServer(server));
  });
}

async function main({ argv, env: hostEnv }: Pick<NodeJS.Process, 'argv' | 'env'>) {
  const cli = parseDevPlatformArgs(argv.slice(2));
  if (cli.help) {
    printUsage();
    return;
  }

  ensureDevRuntimeInstalled();

  const origin = new URL(`http://127.0.0.1:${cli.port}`);
  const infra = cli.noDocker ? readExternalInfra(hostEnv) : await startDisposableDockerInfra(cli.port);
  const cleanups: Array<() => Promise<void> | void> = [() => infra.cleanup()];

  let shuttingDown = false;
  async function shutdown(code = 0) {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log('\n[dev:platform] Cleaning up local platform shell and disposable state...');
    for (const fn of cleanups.splice(0).reverse()) {
      try {
        await fn();
      } catch {
        // fail-open: run every cleanup handler on shutdown.
      }
    }
    process.exit(code);
  }

  process.once('SIGINT', () => void shutdown(0));
  process.once('SIGTERM', () => void shutdown(0));

  try {
    // 1. Run real SQL migrations (0001-0008).
    const migrationClient = new Client({ connectionString: infra.databaseUrl });
    await migrationClient.connect();
    try {
      const applied = await migrate(migrationClient);
      console.log(`[dev:platform] Database migrated (${applied.length} migrations applied).`);
    } finally {
      await migrationClient.end();
    }

    const db = new Pool({ connectionString: infra.databaseUrl });
    cleanups.push(() => db.end());

    // 2. Ensure MinIO bucket & browser CORS exist for direct S3 uploads.
    // Lazy Redis subscribers inside generation routes read DATABASE_URL/REDIS_URL from hostEnv.
    hostEnv.DATABASE_URL = infra.databaseUrl;
    hostEnv.REDIS_URL = infra.redisUrl;
    const env: NodeJS.ProcessEnv = {
      ...hostEnv,
      DATABASE_URL: infra.databaseUrl,
      REDIS_URL: infra.redisUrl,
      S3_BUCKET: infra.s3Bucket,
      S3_REGION: infra.s3Region,
      S3_PRESIGN_GET_TTL_SEC: '900',
      APP_PUBLIC_ORIGIN: origin.origin,
      INTERACTIVE_PREVIEW_PUBLIC_ORIGIN: 'https://preview.opentv.localhost',
      AMR_INTERNAL_TOKEN: randomBytes(24).toString('hex'),
      OPENTV_PILOT_SERVICE_TOKEN: randomBytes(24).toString('hex'),
      TV_PILOT_SEAL_SECRET: randomBytes(32).toString('base64url'),
      OIDC_CLIENT_ID: 'opentv-local-dev',
      OIDC_CLIENT_SECRET: randomBytes(24).toString('hex'),
      OIDC_CALLBACK_URL: `${origin.origin}/auth/callback`,
      SESSION_SECRET: randomBytes(24).toString('hex'),
    };

    const { s3AccessKey: accessKeyId, s3SecretKey: secretAccessKey } = infra;
    const store = storage(env, {
      endpoint: infra.s3Endpoint,
      forcePathStyle: true,
      credentials: { accessKeyId, secretAccessKey },
    });
    cleanups.push(() => store.client.destroy());

    try {
      await store.client.send(new CreateBucketCommand({ Bucket: infra.s3Bucket }));
    } catch {
      // fail-open: bucket may already exist when reusing external MinIO.
    }

    // 3. Seed synthetic auth session in PostgreSQL (never leaves localhost).
    const shellState = defaultLocalShellState();
    const browserToken = randomBytes(24).toString('hex');
    const backendToken = randomBytes(24).toString('hex');
    const browserCookie = `${DEV_BROWSER_COOKIE_NAME}=${browserToken}`;
    const backendCookie = `${sessionCookie}=${backendToken}`;
    const backendSessionHash = digest(backendToken);

    await db.query(
      `INSERT INTO tv_auth_sessions (session_sha256, auth_user_id, app_user_id, workspace_id, expires_at)
       VALUES ($1, $2, $3, $4, now() + interval '24 hours')
       ON CONFLICT (session_sha256) DO UPDATE SET workspace_id = EXCLUDED.workspace_id, revoked_at = NULL`,
      [backendSessionHash, shellState.authUserId, shellState.appUserId, shellState.activeWorkspaceId],
    );

    // 4. Start in-process synthetic AMR + OIDC stub.
    const [amrPort, tvApiPort] = await Promise.all([getFreePort(), getFreePort()]);
    const amrOrigin = `http://127.0.0.1:${amrPort}`;
    env.AMR_API_INTERNAL_URL = amrOrigin;
    env.OIDC_ISSUER = amrOrigin;
    hostEnv.AMR_API_INTERNAL_URL = amrOrigin;
    hostEnv.AMR_INTERNAL_TOKEN = env.AMR_INTERNAL_TOKEN;
    hostEnv.S3_BUCKET = infra.s3Bucket;
    hostEnv.S3_REGION = infra.s3Region;

    const amrServer = await startNodeServer(
      createSyntheticAmrApp({
        internalToken: env.AMR_INTERNAL_TOKEN!,
        state: shellState,
        issuerOrigin: amrOrigin,
      }),
      amrPort,
    );
    cleanups.push(() => new Promise<void>(r => amrServer.close(() => r())));

    // 5. Start real tv-api bound to loopback.
    const tvApiOrigin = `http://127.0.0.1:${tvApiPort}`;
    const apiApp = cloudApp(db, amr(env), store, env);
    const tvApiServer = await startNodeServer(apiApp, tvApiPort);
    cleanups.push(() => new Promise<void>(r => tvApiServer.close(() => r())));

    // 6. Start single Vite 8 server running the od-platform shell + live mounted OpenTV.
    const viteServer = await startPlatformViteServer({
      repoRoot,
      origin,
      tvApiOrigin,
      browserCookie,
      backendCookie,
      shellState,
      onWorkspaceSwitch: async workspaceId => {
        await db.query(
          'UPDATE tv_auth_sessions SET workspace_id = $1 WHERE session_sha256 = $2',
          [workspaceId, backendSessionHash],
        );
      },
    });
    cleanups.push(() => viteServer.close());

    // 7. Seed a sample project through the real Vite gateway to verify the full path.
    if (!cli.noSeed) {
      const headers = {
        Cookie: browserCookie,
        Origin: origin.origin,
        [workspaceHeader]: shellState.activeWorkspaceId,
        'Content-Type': 'application/json',
      };
      const existingRes = await loopbackRequest(`${origin.origin}${cloudPrefix}/projects`, { headers });
      if (existingRes.status < 200 || existingRes.status >= 300) {
        throw new Error(`Gateway health seed check failed (${existingRes.status})`);
      }
      const existing = JSON.parse(existingRes.body) as { projects?: unknown[] };
      if (!existing.projects?.length) {
        const createRes = await loopbackRequest(`${origin.origin}${cloudPrefix}/projects`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ name: 'Local Cloud Studio' }),
        });
        if (createRes.status < 200 || createRes.status >= 300) {
          throw new Error(`Failed to seed sample project (${createRes.status})`);
        }
      }
    }

    console.log('');
    console.log('================================================================');
    console.log(`  Ready: ${origin.origin}/opentv`);
    console.log(`  Workspace: ${shellState.activeWorkspaceId} (synthetic local dev)`);
    console.log('  Loopback-only | No AMR Test | No external telemetry');
    console.log('  Press Ctrl+C to stop and clean up disposable containers.');
    console.log('================================================================');
  } catch (error) {
    console.error('[dev:platform] Startup failed:', error);
    await shutdown(1);
  }
}

if (import.meta.main) {
  void main(process);
}
