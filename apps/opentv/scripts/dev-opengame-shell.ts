import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { CreateBucketCommand } from '@aws-sdk/client-s3';
import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import * as oidc from 'openid-client';
import { Client, Pool } from 'pg';
import { amr, digest } from '../server/cloud/auth/amr.ts';
import { sessionCookie } from '../server/cloud/auth/session.ts';
import { cloudApp } from '../server/cloud/routes/index.ts';
import { storage } from '../server/cloud/storage/index.ts';
import { migrate } from '../server/db/migrate.ts';
import { cloudPrefix, workspaceHeader } from '../shared/cloud-contracts.ts';
import { createSyntheticAmrApp, defaultLocalShellState } from './dev-platform/shell-middleware.ts';

const opentvRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));
const opengameRoot = resolve(opentvRoot, '../..');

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

function dockerRun(args: string[]) {
  return execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function removeContainers(names: string[]) {
  for (const name of names) {
    try {
      execFileSync('docker', ['rm', '-f', name], { stdio: 'ignore' });
    } catch {
      // Container may already be removed.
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
      try { await client.end(); } catch { /* ignore */ }
      await delay(300);
    }
  }
  throw new Error('Timed out waiting for PostgreSQL');
}

function loopbackGet(url: string): Promise<number> {
  return new Promise((resolveStatus, reject) => {
    const req = httpRequest(url, { method: 'GET', timeout: 2000 }, res => {
      res.resume();
      res.on('end', () => resolveStatus(res.statusCode ?? 0));
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end();
  });
}

async function waitForHttp(url: string, accept: (status: number) => boolean, timeoutMs = 45_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const status = await loopbackGet(url);
      if (accept(status)) return;
    } catch {
      // retry
    }
    await delay(300);
  }
  throw new Error(`Timed out waiting for ${url}`);
}

async function startNodeServer(app: { fetch: (req: Request) => Response | Promise<Response> }, port: number) {
  return new Promise<ReturnType<typeof serve>>(resolveServer => {
    const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port }, () => resolveServer(server));
  });
}

async function main() {
  const requestedPort = Number(process.env.STUDIO_PORT || 18789);
  const studioPort = await new Promise<number>((resolvePort) => {
    const probe = createNetServer();
    probe.once('error', () => resolvePort(18790));
    probe.listen(requestedPort, '127.0.0.1', () => {
      probe.close(() => resolvePort(requestedPort));
    });
  });
  const [pgPort, redisPort, minioPort, ogApiPort, tvApiPort, tvWebPort, amrPort] = await Promise.all([
    getFreePort(), getFreePort(), getFreePort(), getFreePort(), getFreePort(), getFreePort(), getFreePort(),
  ]);

  const runId = randomBytes(4).toString('hex');
  const pgName = `opengame-tv-pg-${runId}`;
  const redisName = `opengame-tv-redis-${runId}`;
  const minioName = `opengame-tv-minio-${runId}`;
  const pgPass = randomBytes(12).toString('hex');
  const s3Key = 'openmotion';
  const s3Secret = randomBytes(16).toString('hex');
  const children: ChildProcess[] = [];
  const cleanups: Array<() => Promise<void> | void> = [];

  let shuttingDown = false;
  async function shutdown(code = 0) {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log('\n[dev:opengame-tv] Shutting down unified local shell & containers...');
    for (const child of children) {
      try { child.kill('SIGTERM'); } catch { /* ignore */ }
    }
    for (const fn of cleanups.splice(0).reverse()) {
      try { await fn(); } catch { /* ignore */ }
    }
    removeContainers([pgName, redisName, minioName]);
    process.exit(code);
  }
  process.once('SIGINT', () => void shutdown(0));
  process.once('SIGTERM', () => void shutdown(0));

  const studioOrigin = `http://127.0.0.1:${studioPort}`;
  const localhostOrigin = `http://localhost:${studioPort}`;
  const corsOrigins = `${studioOrigin},${localhostOrigin}`;

  console.log(`[dev:opengame-tv] Starting disposable Postgres (${pgPort}), Redis (${redisPort}), MinIO (${minioPort})...`);
  dockerRun([
    'run', '-d', '--rm', '--name', pgName,
    '-e', 'POSTGRES_USER=openmotion',
    '-e', `POSTGRES_PASSWORD=${pgPass}`,
    '-e', 'POSTGRES_DB=openmotion',
    '-p', `127.0.0.1:${pgPort}:5432`,
    'postgres:16-alpine',
  ]);
  dockerRun([
    'run', '-d', '--rm', '--name', redisName,
    '-p', `127.0.0.1:${redisPort}:6379`,
    'redis:7-alpine',
  ]);
  dockerRun([
    'run', '-d', '--rm', '--name', minioName,
    '-e', `MINIO_ROOT_USER=${s3Key}`,
    '-e', `MINIO_ROOT_PASSWORD=${s3Secret}`,
    '-e', `MINIO_API_CORS_ALLOW_ORIGIN=${corsOrigins}`,
    '-p', `127.0.0.1:${minioPort}:9000`,
    'quay.io/minio/minio:latest',
    'server', '/data',
  ]);

  const ogDbUrl = `postgresql://openmotion:${pgPass}@127.0.0.1:${pgPort}/openmotion`;
  const tvDbUrl = `postgresql://openmotion:${pgPass}@127.0.0.1:${pgPort}/opentv`;
  const redisUrl = `redis://127.0.0.1:${redisPort}`;
  const s3Endpoint = `http://127.0.0.1:${minioPort}`;

  await Promise.all([
    waitForPostgres(ogDbUrl),
    waitForHttp(`${s3Endpoint}/minio/health/live`, s => s === 200),
  ]);

  // Create separate `opentv` database in the same disposable Postgres instance.
  const adminClient = new Client({ connectionString: ogDbUrl });
  await adminClient.connect();
  try {
    await adminClient.query('CREATE DATABASE opentv');
  } finally {
    await adminClient.end();
  }

  // 1. Migrate OpenGame DB & init OpenGame S3 bucket.
  const ogEnv: NodeJS.ProcessEnv = {
    ...process.env,
    DATABASE_URL: ogDbUrl,
    REDIS_URL: redisUrl,
    S3_ENDPOINT: s3Endpoint,
    S3_PUBLIC_ENDPOINT: s3Endpoint,
    S3_REGION: 'us-east-1',
    S3_BUCKET: 'openmotion',
    S3_ACCESS_KEY_ID: s3Key,
    S3_SECRET_ACCESS_KEY: s3Secret,
    S3_FORCE_PATH_STYLE: 'true',
    S3_CORS_ALLOWED_ORIGINS: corsOrigins,
    MODEL_GATEWAY_MODE: 'mock',
    AUTH_MODE: 'dev',
    BIND_HOST: '127.0.0.1',
    HOST: '127.0.0.1',
    PORT: String(ogApiPort),
    APP_PUBLIC_ORIGIN: `http://127.0.0.1:${ogApiPort}`,
  };
  console.log('[dev:opengame-tv] Migrating OpenGame DB...');
  execFileSync('npm', ['run', 'db:migrate'], { cwd: opengameRoot, env: ogEnv, stdio: 'inherit' });

  // 2. Migrate OpenTV DB & create OpenTV S3 bucket + synthetic AMR + OpenTV Cloud API.
  const tvMigClient = new Client({ connectionString: tvDbUrl });
  await tvMigClient.connect();
  try {
    const applied = await migrate(tvMigClient);
    console.log(`[dev:opengame-tv] OpenTV DB migrated (${applied.length} migrations).`);
  } finally {
    await tvMigClient.end();
  }

  const tvDb = new Pool({ connectionString: tvDbUrl });
  cleanups.push(() => tvDb.end());

  const amrOrigin = `http://127.0.0.1:${amrPort}`;
  const tvEnv: NodeJS.ProcessEnv = {
    ...process.env,
    DATABASE_URL: tvDbUrl,
    REDIS_URL: redisUrl,
    S3_BUCKET: 'opentv-local-dev',
    S3_REGION: 'us-east-1',
    S3_PRESIGN_GET_TTL_SEC: '900',
    APP_PUBLIC_ORIGIN: studioOrigin,
    INTERACTIVE_PREVIEW_PUBLIC_ORIGIN: 'https://preview.opentv.localhost',
    AMR_API_INTERNAL_URL: amrOrigin,
    AMR_INTERNAL_TOKEN: randomBytes(24).toString('hex'),
    OPENTV_PILOT_SERVICE_TOKEN: randomBytes(24).toString('hex'),
    TV_PILOT_SEAL_SECRET: randomBytes(32).toString('base64url'),
    OIDC_ISSUER: amrOrigin,
    OIDC_CLIENT_ID: 'opentv-local-dev',
    OIDC_CLIENT_SECRET: randomBytes(24).toString('hex'),
    OIDC_CALLBACK_URL: `${studioOrigin}/auth/callback`,
    SESSION_SECRET: randomBytes(24).toString('hex'),
  };
  Object.assign(process.env, {
    DATABASE_URL: tvDbUrl,
    REDIS_URL: redisUrl,
    AMR_API_INTERNAL_URL: amrOrigin,
    AMR_INTERNAL_TOKEN: tvEnv.AMR_INTERNAL_TOKEN,
    S3_BUCKET: tvEnv.S3_BUCKET,
    S3_REGION: tvEnv.S3_REGION,
  });

  const accessKeyId = s3Key;
  const secretAccessKey = s3Secret;
  const tvStore = storage(tvEnv, {
    endpoint: s3Endpoint,
    forcePathStyle: true,
    credentials: { accessKeyId, secretAccessKey },
  });
  cleanups.push(() => tvStore.client.destroy());
  for (const bucket of ['openmotion', 'opentv-local-dev']) {
    try {
      await tvStore.client.send(new CreateBucketCommand({ Bucket: bucket }));
    } catch { /* already exists */ }
  }

  const shellState = defaultLocalShellState();
  const backendToken = randomBytes(24).toString('hex');
  const backendCookie = `${sessionCookie}=${backendToken}`;
  await tvDb.query(
    `INSERT INTO tv_auth_sessions (session_sha256, auth_user_id, app_user_id, workspace_id, expires_at)
     VALUES ($1, $2, $3, $4, now() + interval '24 hours')
     ON CONFLICT (session_sha256) DO UPDATE SET workspace_id = EXCLUDED.workspace_id, revoked_at = NULL`,
    [digest(backendToken), shellState.authUserId, shellState.appUserId, shellState.activeWorkspaceId],
  );

  const amrServer = await startNodeServer(createSyntheticAmrApp({
    state: shellState,
    internalToken: tvEnv.AMR_INTERNAL_TOKEN!,
    issuerOrigin: amrOrigin,
  }), amrPort);
  cleanups.push(() => new Promise<void>(r => amrServer.close(() => r())));

  const rawTvApp = cloudApp(tvDb, amr(tvEnv), tvStore, tvEnv, {
    execute: [oidc.allowInsecureRequests],
  });
  const tvProxyApp = new Hono();
  tvProxyApp.all('*', async (c) => {
    const req = c.req.raw;
    const headers = new Headers(req.headers);
    const existingCookie = headers.get('cookie');
    headers.set('cookie', existingCookie ? `${existingCookie}; ${backendCookie}` : backendCookie);
    if (!headers.get(workspaceHeader)) headers.set(workspaceHeader, shellState.activeWorkspaceId);
    const publicHost = new URL(studioOrigin).host;
    headers.set('host', publicHost);
    headers.set('origin', studioOrigin);
    headers.set('referer', `${studioOrigin}/`);
    headers.set('sec-fetch-site', 'same-origin');
    const incomingUrl = new URL(req.url);
    incomingUrl.protocol = 'http:';
    incomingUrl.host = publicHost;
    const forwarded = new Request(incomingUrl.toString(), {
      method: req.method,
      headers,
      body: req.method === 'GET' || req.method === 'HEAD' ? undefined : req.body,
      // @ts-expect-error Node fetch duplex option
      duplex: req.method === 'GET' || req.method === 'HEAD' ? undefined : 'half',
    });
    return rawTvApp.fetch(forwarded);
  });
  const tvApiServer = await startNodeServer(tvProxyApp, tvApiPort);
  cleanups.push(() => new Promise<void>(r => tvApiServer.close(() => r())));

  // Seed default OpenTV project.
  await fetch(`http://127.0.0.1:${tvApiPort}${cloudPrefix}/projects`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', [workspaceHeader]: shellState.activeWorkspaceId },
    body: JSON.stringify({ name: 'Local Cloud Studio', description: 'Unified OpenDesign TV Studio workspace' }),
  });

  // 3. Start OpenGame Cloud API (4174).
  console.log(`[dev:opengame-tv] Starting OpenGame Cloud API (127.0.0.1:${ogApiPort})...`);
  const ogApiChild = spawn(process.execPath, ['--experimental-strip-types', 'src/entrypoints/api.ts'], {
    cwd: opengameRoot,
    env: ogEnv,
    stdio: 'inherit',
  });
  children.push(ogApiChild);
  await waitForHttp(`http://127.0.0.1:${ogApiPort}/api/health/ready`, s => s === 200);

  // 4. Start OpenTV Web Vite server (5175, mounted at /opentv-app/).
  console.log(`[dev:opengame-tv] Starting OpenTV Web Vite (127.0.0.1:${tvWebPort}/opentv-app/)...`);
  const tvViteBin = resolve(opentvRoot, 'node_modules/.bin/vite');
  const tvWebChild = spawn(tvViteBin, ['--config', 'web/vite.config.ts', '--host', '127.0.0.1', '--port', String(tvWebPort), '--strictPort'], {
    cwd: opentvRoot,
    env: {
      ...process.env,
      OPENTV_WEB_BASE: '/opentv-app/',
      OPENTV_WEB_PORT: String(tvWebPort),
      OPENTV_PORT: String(tvApiPort),
    },
    stdio: 'inherit',
  });
  children.push(tvWebChild);
  await waitForHttp(`http://127.0.0.1:${tvWebPort}/opentv-app/`, s => s >= 200 && s < 400);

  // 5. Start OpenGame Unified Studio Vite server on studioPort (default 18789).
  console.log(`[dev:opengame-tv] Starting Unified OpenDesign Studio (localhost:${studioPort})...`);
  const ogViteBin = resolve(opengameRoot, 'node_modules/.bin/vite');
  const ogStudioChild = spawn(ogViteBin, ['--config', 'studio/vite.dev.config.ts', '--host', 'localhost', '--port', String(studioPort), '--strictPort'], {
    cwd: opengameRoot,
    env: {
      ...process.env,
      APP_REMOTE_STUDIO_ORIGIN: `http://127.0.0.1:${ogApiPort}`,
      APP_DEV_OPENTV_API_ORIGIN: `http://127.0.0.1:${tvApiPort}`,
      APP_DEV_OPENTV_WEB_ORIGIN: `http://127.0.0.1:${tvWebPort}`,
    },
    stdio: 'inherit',
  });
  children.push(ogStudioChild);
  await waitForHttp(`http://localhost:${studioPort}/studios/tv`, s => s >= 200 && s < 400);

  console.log([
    '',
    '================================================================',
    `  Ready (TV Studio):   http://localhost:${studioPort}/studios/tv`,
    `  Ready (Game Studio): http://localhost:${studioPort}/studios/game`,
    `  Ready (Explore):     http://localhost:${studioPort}/explore`,
    '  Unified OpenDesign Studio shell + local Postgres/Redis/MinIO',
    '  Press Ctrl+C to stop and clean up disposable containers.',
    '================================================================',
    '',
  ].join('\n'));
}

main().catch(err => {
  console.error('[dev:opengame-tv]', err);
  process.exit(1);
});
