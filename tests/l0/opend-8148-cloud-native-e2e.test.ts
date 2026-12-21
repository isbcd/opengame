import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Redis as IORedis } from 'ioredis';
import { sql } from 'drizzle-orm';

import { getChannelAdapter } from '../../src/channels/adapters/index.ts';
import { clearFeishuTokenCache } from '../../src/channels/adapters/feishu.ts';
import {
  DEFAULT_CHANNEL_ATTACHMENT_TIMEOUT_MS,
  downloadInboundAttachment,
} from '../../src/channels/attachment-downloader.ts';
import { createCloudChannelAdapters } from '../../src/channels/cloud-adapters.ts';
import {
  buildChannelCredentialAad,
  CHANNEL_CREDENTIAL_AAD_DOMAIN,
  ChannelCredentialCipher,
  reencryptChannelCredentials,
} from '../../src/channels/crypto.ts';
import { createChannelRouter } from '../../src/channels/router.ts';
import { createPgChannelStore } from '../../src/channels/stores/pg-store.ts';
import { createRedisChannelCoordinator } from '../../src/channels/stores/redis-coord.ts';
import { createRedisCloudTurnJobPort } from '../../src/channels/turn-job-port.ts';
import type {
  ChannelCollaborationPort,
  ChannelSuperAgentRunner,
  DecryptedChannel,
  OutboundChannelMessage,
} from '../../src/channels/types.ts';
import { createPat } from '../../src/auth/pat.ts';
import { createPgAuthStore, InMemoryAuthCache } from '../../src/auth/store.ts';
import type { AuthContext } from '../../src/contracts/auth.ts';
import { isCloudError } from '../../src/contracts/errors.ts';
import { createDbHandle, type DbHandle } from '../../src/db/client.ts';
import { createApiApp } from '../../src/entrypoints/api.ts';
import { parseConfig } from '../../src/infra/config.ts';
import { createRedisClient, RedisEventBus } from '../../src/infra/redis.ts';
import { createAmrGatedBrainPort, type BillingPreflightBlockedEvent } from '../../src/personal-agent/amr-billing.ts';
import { generateProactiveBriefs, type BriefLang } from '../../src/personal-agent/briefs.ts';
import { createHttpLlmBrainPort, resolveEnvLlmConfig } from '../../src/personal-agent/llm-client.ts';
import { buildMemoryDigest } from '../../src/personal-agent/memory-digest.ts';
import { createPgPersonalAgentStore } from '../../src/personal-agent/pg-store.ts';
import { createPersonalAgentRuntime } from '../../src/personal-agent/runtime.ts';
import { normalizeChannelConfig } from '../../shared/channels.ts';
import type { ChannelSuperAgentTurnResult, PersonalAgentSessionsPort } from '../../src/personal-agent/types.ts';
import type { StoragePort } from '../../src/contracts/storage.ts';
import {
  createDiscordSimulator,
  createFeishuSimulator,
  createSlackSimulator,
} from '../harness/channel-simulator.ts';
import {
  checkDockerAvailable,
  listOp8148CnContainers,
  startDualReplicaEnv,
  type DualReplicaEnv,
  type ReplicaProcessHandle,
} from '../harness/dual-replica-env.ts';
import { createFakeAmrBillingServer, type FakeAmrBillingServer } from '../harness/fake-amr-billing.ts';
import { createMockDnsLookup, createSsrfOomFixture } from '../harness/ssrf-oom-fixture.ts';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const WORKER_CHANNELS_SCRIPT = path.join(REPO_ROOT, 'src/entrypoints/worker-channels.ts');

const KEK_V1 = 'op8148-v1-test-encryption-key-material-64bytes-0123456789abcdef';
const KEK_V2 = 'op8148-v2-rotated-encryption-key-material-64bytes-fedcba98765432';
const INTERNAL_TOKEN = 'op8148-internal-s2s-secret-token-xyz';

const STUB_STORAGE: StoragePort = {
  backend: 'local',
  putObject: async () => ({ key: 'stub', size: 0, etag: 'stub' }),
  getObject: async () => null,
  headObject: async () => null,
  deleteObject: async () => {},
  listObjects: async () => [],
  getSignedGetUrl: async () => 'http://127.0.0.1/stub',
  getSignedPutUrl: async () => 'http://127.0.0.1/stub',
  healthCheck: async () => true,
} as unknown as StoragePort;

async function waitUntil(
  predicate: () => Promise<boolean> | boolean,
  timeoutMs = 15_000,
  intervalMs = 100,
  label = 'condition',
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
}

async function fetchJson(url: string, init?: RequestInit): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(url, init);
  const text = await res.text();
  let body: Record<string, unknown> = {};
  try {
    body = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    body = { raw: text };
  }
  return { status: res.status, body };
}

function buildTestConfig(env: DualReplicaEnv, overrides: Record<string, string | undefined> = {}) {
  const raw: Record<string, string | undefined> = {
    NODE_ENV: 'test',
    APP_DEPLOYMENT_MODE: 'cloud',
    APP_PRODUCT: 'opengame',
    APP_PUBLIC_ORIGIN: 'https://cloud.opendesign.test',
    DATABASE_URL: env.databaseUrl,
    REDIS_URL: env.redisUrl,
    AUTH_MODE: 'oidc',
    OIDC_ISSUER: 'https://sso.opendesign.test',
    OIDC_CLIENT_ID: 'opendesign-cloud-test',
    SESSION_SECRET: 'op8148-session-secret-minimum-32-characters-long-xyz',
    MODEL_GATEWAY_MODE: 'mock',
    ALLOW_INSECURE_DEV_AUTH: 'false',
    PAT_AUTH_ENABLED: 'true',
    STORAGE_BACKEND: 'local',
    LOCAL_STORAGE_DIR: '/tmp/op8148-cn-stub-storage',
    ...overrides,
  };
  return parseConfig(raw);
}

describe('OPEND-8148 Stage 3A: Pure-Cloud E2E & Dual-Process Worker HA Suite', () => {
  let dockerReady = false;
  let env: DualReplicaEnv;
  let dbHandle: DbHandle;
  let redis: IORedis;
  let eventBus: RedisEventBus;
  let authStore: ReturnType<typeof createPgAuthStore>;

  // Seeded tenants in real PG16
  let ownerA: { userId: string; workspaceId: string; pat: string; auth: AuthContext };
  let viewerA: { userId: string; workspaceId: string; pat: string; auth: AuthContext };
  let ownerB: { userId: string; workspaceId: string; pat: string; auth: AuthContext };

  before(async () => {
    const docker = await checkDockerAvailable();
    assert.equal(docker.available, true, `Docker must be available for cloud-native E2E: ${docker.error ?? ''}`);
    dockerReady = true;

    env = await startDualReplicaEnv();
    const migrated = await env.applyMigrations();
    assert.ok(migrated.appliedFiles.length > 0, 'Expected SQL migrations to be applied');

    dbHandle = createDbHandle({ connectionString: env.databaseUrl, max: 10 });
    redis = createRedisClient(env.redisUrl, 'command');
    eventBus = new RedisEventBus(env.redisUrl);
    authStore = createPgAuthStore(dbHandle.db);

    const mOwnerA = await authStore.projectAmrUserAndWorkspace({
      appUserId: 'app-user-a-owner',
      oidcSub: 'oidc:app-user-a-owner',
      email: 'owner-a@opendesign.test',
      displayName: 'Owner A',
      externalWorkspaceId: 'ext-ws-a',
      workspaceName: 'Workspace Alpha',
      role: 'owner',
    });
    const authOwnerA: AuthContext = {
      userId: mOwnerA.user.id,
      workspaceId: mOwnerA.workspace.id,
      role: 'owner',
      scopes: ['projects:read', 'projects:write', 'assets:read', 'assets:write', 'exports:write', 'mcp:tools'],
      authMode: 'oidc',
      authMethod: 'pat',
      entry: 'api',
      effectiveWriteAccess: 'writable',
    };
    const patOwnerA = await createPat(authStore, authOwnerA, { name: 'owner-a-pat' });
    ownerA = {
      userId: mOwnerA.user.id,
      workspaceId: mOwnerA.workspace.id,
      pat: patOwnerA.token,
      auth: authOwnerA,
    };

    const mViewerA = await authStore.projectAmrUserAndWorkspace({
      appUserId: 'app-user-a-viewer',
      oidcSub: 'oidc:app-user-a-viewer',
      email: 'viewer-a@opendesign.test',
      displayName: 'Viewer A',
      externalWorkspaceId: 'ext-ws-a',
      workspaceName: 'Workspace Alpha',
      role: 'viewer',
    });
    const authViewerA: AuthContext = {
      userId: mViewerA.user.id,
      workspaceId: mViewerA.workspace.id,
      role: 'viewer',
      scopes: ['projects:read', 'assets:read', 'mcp:tools'],
      authMode: 'oidc',
      authMethod: 'pat',
      entry: 'api',
      effectiveWriteAccess: 'writable',
    };
    const patViewerA = await createPat(authStore, authViewerA, { name: 'viewer-a-pat' });
    viewerA = {
      userId: mViewerA.user.id,
      workspaceId: mViewerA.workspace.id,
      pat: patViewerA.token,
      auth: authViewerA,
    };

    const mOwnerB = await authStore.projectAmrUserAndWorkspace({
      appUserId: 'app-user-b-owner',
      oidcSub: 'oidc:app-user-b-owner',
      email: 'owner-b@opendesign.test',
      displayName: 'Owner B',
      externalWorkspaceId: 'ext-ws-b',
      workspaceName: 'Workspace Beta',
      role: 'owner',
    });
    const authOwnerB: AuthContext = {
      userId: mOwnerB.user.id,
      workspaceId: mOwnerB.workspace.id,
      role: 'owner',
      scopes: ['projects:read', 'projects:write', 'assets:read', 'assets:write', 'exports:write', 'mcp:tools'],
      authMode: 'oidc',
      authMethod: 'pat',
      entry: 'api',
      effectiveWriteAccess: 'writable',
    };
    const patOwnerB = await createPat(authStore, authOwnerB, { name: 'owner-b-pat' });
    ownerB = {
      userId: mOwnerB.user.id,
      workspaceId: mOwnerB.workspace.id,
      pat: patOwnerB.token,
      auth: authOwnerB,
    };
  });

  after(async () => {
    clearFeishuTokenCache();
    await eventBus?.close().catch(() => {});
    await redis?.quit().catch(() => {});
    await dbHandle?.close().catch(() => {});
    if (env) {
      await env.teardown();
    }
    if (dockerReady) {
      const remaining = await listOp8148CnContainers();
      assert.deepEqual(remaining, [], `Expected zero lingering op8148-cn-* containers, found: ${remaining.join(', ')}`);
    }
  });

  // =========================================================================
  // Group A: api.ts Pure-Cloud Mounting, Fail-Closed KEK & /api/health/ready
  // =========================================================================
  describe('Group A: api.ts Pure-Cloud Mounting, Fail-Closed KEK Isolation & /api/health/ready', () => {
    it('keeps API alive when KEK is missing while fail-closing channel routes with 503 CHANNEL_ENCRYPTION_UNAVAILABLE', async () => {
      const config = buildTestConfig(env, {
        CHANNEL_CREDENTIAL_ENCRYPTION_KEY: undefined,
        CHANNEL_CREDENTIAL_ENCRYPTION_KEYS: undefined,
      });
      const { app, cloudTracking, unregisterShelfBridge } = createApiApp({
        config,
        db: dbHandle.db,
        checkDbHealth: dbHandle.checkHealth,
        checkStorageHealth: async () => true,
        storage: STUB_STORAGE,
        queues: {} as never,
        authStore,
        authCache: new InMemoryAuthCache(),
        eventBus,
        channelRedis: redis,
        disableWelcomeBootstrap: true,
      });

      try {
        const readyRes = await app.request('/api/health/ready');
        assert.equal(readyRes.status, 200);
        const readyBody = (await readyRes.json()) as Record<string, unknown>;
        assert.equal(readyBody.ok, true);
        const channelsHealth = readyBody.channels as Record<string, unknown>;
        assert.equal(channelsHealth.encryption, 'unconfigured');
        assert.equal(channelsHealth.status, 'degraded');
        assert.equal(channelsHealth.coordinator, 'redis');
        assert.equal(channelsHealth.gateway, 'worker_managed');

        for (const prefix of ['/cloud-api/channels', '/motion-api/channels']) {
          const listRes = await app.request(prefix, {
            headers: { Authorization: `Bearer ${ownerA.pat}` },
          });
          assert.equal(listRes.status, 503, `${prefix} GET should fail closed with 503`);
          const listErr = (await listRes.json()) as { code?: string };
          assert.equal(listErr.code, 'CHANNEL_ENCRYPTION_UNAVAILABLE');

          const createRes = await app.request(prefix, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${ownerA.pat}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              platform: 'feishu',
              name: 'Should Fail Closed',
              credentials: { appId: 'cli_fail', appSecret: 'sec_fail_1234567890' },
            }),
          });
          assert.equal(createRes.status, 503, `${prefix} POST should fail closed with 503`);
          const createErr = (await createRes.json()) as { code?: string };
          assert.equal(createErr.code, 'CHANNEL_ENCRYPTION_UNAVAILABLE');
        }
      } finally {
        unregisterShelfBridge();
        await cloudTracking.shutdown({ timeoutMs: 500 });
      }
    });

    it('mounts channels & personal-agent aliases, enforces 401/403/404/masking, blocks non-cloud platforms, and starts zero gateways in API', async () => {
      const config = buildTestConfig(env, {
        CHANNEL_CREDENTIAL_ENCRYPTION_KEY: `v1:${KEK_V1}`,
      });
      const { app, cloudTracking, unregisterShelfBridge } = createApiApp({
        config,
        db: dbHandle.db,
        checkDbHealth: dbHandle.checkHealth,
        checkStorageHealth: async () => true,
        storage: STUB_STORAGE,
        queues: {} as never,
        authStore,
        authCache: new InMemoryAuthCache(),
        eventBus,
        channelRedis: redis,
        disableWelcomeBootstrap: true,
      });

      try {
        // 1. /api/health/ready reports channels ready + worker_managed
        const readyRes = await app.request('/api/health/ready');
        assert.equal(readyRes.status, 200);
        const readyBody = (await readyRes.json()) as {
          ok: boolean;
          channels: { status: string; encryption: string; coordinator: string; gateway: string };
        };
        assert.equal(readyBody.ok, true);
        assert.deepEqual(readyBody.channels, {
          status: 'ready',
          encryption: 'ready',
          coordinator: 'redis',
          gateway: 'worker_managed',
        });

        // 2. 401 unauthenticated across all 4 prefixes
        for (const pathUrl of [
          '/cloud-api/channels',
          '/motion-api/channels',
          '/cloud-api/personal-agent',
          '/motion-api/personal-agent',
        ]) {
          const res = await app.request(pathUrl);
          assert.equal(res.status, 401, `${pathUrl} must reject unauthenticated requests`);
        }

        // 3. 403 viewer cannot create channel or mutate personal-agent
        const viewerChannelRes = await app.request('/cloud-api/channels', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${viewerA.pat}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            platform: 'feishu',
            name: 'Viewer Denied',
            credentials: { appId: 'cli_viewer', appSecret: 'sec_viewer_secret_9999' },
          }),
        });
        assert.equal(viewerChannelRes.status, 403);

        const viewerPaRes = await app.request('/cloud-api/personal-agent/profile', {
          method: 'PATCH',
          headers: {
            Authorization: `Bearer ${viewerA.pat}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ name: 'Hijack' }),
        });
        assert.equal(viewerPaRes.status, 403);

        // 4. Non-cloud platforms rejected in pure-cloud mode
        for (const blockedPlatform of ['wechat', 'qq']) {
          const blockedRes = await app.request('/cloud-api/channels', {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${ownerA.pat}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({
              platform: blockedPlatform,
              name: `Blocked ${blockedPlatform}`,
              credentials: { appId: 'id_1', appSecret: 'secret_1234567890' },
            }),
          });
          assert.equal(blockedRes.status, 400);
          const errBody = (await blockedRes.json()) as { code?: string };
          assert.equal(errBody.code, 'INVALID_ARGUMENT');
        }

        // 5. Owner A creates Feishu channel -> credentials masked (no plaintext secret)
        const rawSecret = 'super-secret-feishu-plaintext-99887766';
        const createRes = await app.request('/cloud-api/channels', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${ownerA.pat}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            platform: 'feishu',
            name: 'Alpha Feishu Bot',
            credentials: { appId: 'cli_alpha_001', appSecret: rawSecret },
          }),
        });
        assert.equal(createRes.status, 201);
        const createText = await createRes.text();
        assert.equal(createText.includes(rawSecret), false, 'Plaintext appSecret must never appear in response');
        const created = JSON.parse(createText) as { channel: { id: string; credentials: { hints: Record<string, string> } } };
        assert.ok(created.channel.id);
        assert.equal(created.channel.credentials.hints.appId, 'cli_alpha_001');
        assert.ok(created.channel.credentials.hints.appSecret?.endsWith('7766'));

        // 6. Accessible via /motion-api/channels alias too, still masked
        const motionListRes = await app.request('/motion-api/channels', {
          headers: { Authorization: `Bearer ${ownerA.pat}` },
        });
        assert.equal(motionListRes.status, 200);
        const motionListText = await motionListRes.text();
        assert.equal(motionListText.includes(rawSecret), false);
        assert.equal(motionListText.includes(created.channel.id), true);

        // 7. 404 cross-tenant isolation (Owner B cannot see Owner A's channel)
        const crossTenantRes = await app.request(`/cloud-api/channels/${created.channel.id}`, {
          headers: { Authorization: `Bearer ${ownerB.pat}` },
        });
        assert.equal(crossTenantRes.status, 404);

        // 8. Personal Agent accessible on both aliases
        const paStateRes = await app.request('/motion-api/personal-agent', {
          headers: { Authorization: `Bearer ${ownerA.pat}` },
        });
        assert.equal(paStateRes.status, 200);
        const paCloudRes = await app.request('/cloud-api/personal-agent', {
          headers: { Authorization: `Bearer ${ownerA.pat}` },
        });
        assert.equal(paCloudRes.status, 200);

        // 9. API process MUST NEVER acquire any channel gateway lease in Redis
        const leaseKeys = await redis.keys('og:channel:lease:*');
        assert.deepEqual(leaseKeys, [], 'API process must never start channel long-connection gateways or hold leases');

        // Clean up channel created in Group A so Group F starts from a clean slate
        const delRes = await app.request(`/cloud-api/channels/${created.channel.id}`, {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${ownerA.pat}` },
        });
        assert.equal(delRes.status, 200);
      } finally {
        unregisterShelfBridge();
        await cloudTracking.shutdown({ timeoutMs: 500 });
      }
    });
  });

  // =========================================================================
  // Group B: Multi-Version KEK v1 -> v2 Rotation & Fail-Closed Guards
  // =========================================================================
  describe('Group B: Multi-Version KEK v1 -> v2 Rotation & Fail-Closed', () => {
    it('rotates v1 -> v2 with fixed AAD domain "1", reencrypts PG rows, rejects retired v1 with 503 KEY_VERSION_UNAVAILABLE, and blocks dev/short-key fallback', async () => {
      assert.equal(CHANNEL_CREDENTIAL_AAD_DOMAIN, '1');
      assert.deepEqual(
        buildChannelCredentialAad(ownerA.workspaceId, ownerA.userId, 'ch_aad_check'),
        ['channel', '1', ownerA.workspaceId, ownerA.userId, 'ch_aad_check'],
      );

      // Fail-closed: short key (<32) and dev mode never fall back
      const shortCipher = new ChannelCredentialCipher({
        AUTH_MODE: 'dev',
        ALLOW_INSECURE_DEV_AUTH: true,
        NODE_ENV: 'development',
        APP_DEPLOYMENT_MODE: 'cloud',
        CHANNEL_CREDENTIAL_ENCRYPTION_KEY: 'too-short-secret',
      });
      assert.equal(shortCipher.hasActiveKey(), false);
      assert.throws(
        () => shortCipher.getActiveKeyVersion(),
        (err: unknown) => isCloudError(err) && err.status === 503 && err.code === 'CHANNEL_ENCRYPTION_UNAVAILABLE',
      );

      // Phase 1: Seal two channels under v1 in real PG16
      const cipherV1 = new ChannelCredentialCipher({
        AUTH_MODE: 'oidc',
        ALLOW_INSECURE_DEV_AUTH: false,
        NODE_ENV: 'production',
        APP_DEPLOYMENT_MODE: 'cloud',
        CHANNEL_CREDENTIAL_ENCRYPTION_KEY: `v1:${KEK_V1}`,
      });
      assert.equal(cipherV1.getActiveKeyVersion(), 1);
      const storeV1 = createPgChannelStore(dbHandle.db, cipherV1);

      const chMigrated = await storeV1.create({
        id: randomUUID(),
        workspaceId: ownerA.workspaceId,
        ownerId: ownerA.userId,
        platform: 'feishu',
        name: 'Rotate Me',
        enabled: true,
        transport: 'feishu_ws',
        config: normalizeChannelConfig('feishu', { domain: 'feishu' }),
        credentials: { appId: 'cli_rot_1', appSecret: 'secret_rotate_alpha_1234' },
        botIdentity: null,
        webhookSecretHash: null,
      });
      const chUnmigrated = await storeV1.create({
        id: randomUUID(),
        workspaceId: ownerA.workspaceId,
        ownerId: ownerA.userId,
        platform: 'discord',
        name: 'Leave On V1',
        enabled: true,
        transport: 'discord_gateway',
        config: normalizeChannelConfig('discord', {}),
        credentials: { botToken: 'discord_bot_token_v1_secret_9876' },
        botIdentity: null,
        webhookSecretHash: null,
      });
      try {
        assert.equal(chMigrated.credentialsKeyVersion, 1);

        // Cross-tenant / owner AAD mismatch MUST throw
        assert.throws(
          () =>
            cipherV1.open(
              { workspaceId: ownerB.workspaceId, ownerId: ownerA.userId, channelId: chMigrated.id },
              { keyVersion: chMigrated.credentialsKeyVersion, encrypted: chMigrated.credentialsEncrypted },
            ),
          (err: unknown) => isCloudError(err) && err.status === 503,
        );

        // Phase 2: Dual keyring (v1 + v2 active) -> reencryptChannelCredentials upgrades chMigrated to v2
        const cipherDual = new ChannelCredentialCipher({
          AUTH_MODE: 'oidc',
          ALLOW_INSECURE_DEV_AUTH: false,
          NODE_ENV: 'production',
          APP_DEPLOYMENT_MODE: 'cloud',
          CHANNEL_CREDENTIAL_ENCRYPTION_KEYS: `v1:${KEK_V1},v2:${KEK_V2}`,
          CHANNEL_CREDENTIAL_ACTIVE_KEY_VERSION: 2,
        });
        assert.equal(cipherDual.getActiveKeyVersion(), 2);

        const reenc = reencryptChannelCredentials(
          cipherDual,
          { workspaceId: ownerA.workspaceId, ownerId: ownerA.userId, channelId: chMigrated.id },
          { keyVersion: chMigrated.credentialsKeyVersion, encrypted: chMigrated.credentialsEncrypted },
        );
        assert.equal(reenc.reencrypted, true);
        assert.equal(reenc.keyVersion, 2);
        assert.ok(reenc.encrypted.startsWith('v2:'));

        // Idempotent second call
        const reencAgain = reencryptChannelCredentials(
          cipherDual,
          { workspaceId: ownerA.workspaceId, ownerId: ownerA.userId, channelId: chMigrated.id },
          { keyVersion: reenc.keyVersion, encrypted: reenc.encrypted },
        );
        assert.equal(reencAgain.reencrypted, false);

        // Persist rotated ciphertext to PG for chMigrated
        await dbHandle.db.execute(
          sql`UPDATE channels SET credentials_key_version = ${reenc.keyVersion}, credentials_encrypted = ${reenc.encrypted} WHERE id = ${chMigrated.id}`,
        );

        // Phase 3: Retire v1 (only v2 remains)
        const cipherV2Only = new ChannelCredentialCipher({
          AUTH_MODE: 'oidc',
          ALLOW_INSECURE_DEV_AUTH: false,
          NODE_ENV: 'production',
          APP_DEPLOYMENT_MODE: 'cloud',
          CHANNEL_CREDENTIAL_ENCRYPTION_KEYS: `v2:${KEK_V2}`,
        });
        assert.equal(cipherV2Only.getActiveKeyVersion(), 2);
        const storeV2 = createPgChannelStore(dbHandle.db, cipherV2Only);

        const openedMigrated = await storeV2.getByOwner({ workspaceId: ownerA.workspaceId, ownerId: ownerA.userId }, chMigrated.id);
        assert.equal(openedMigrated?.credentials.appSecret, 'secret_rotate_alpha_1234');

        // Unmigrated v1 row fails closed with 503 KEY_VERSION_UNAVAILABLE
        await assert.rejects(
          () => storeV2.getByOwner({ workspaceId: ownerA.workspaceId, ownerId: ownerA.userId }, chUnmigrated.id),
          (err: unknown) => isCloudError(err) && err.status === 503 && err.code === 'KEY_VERSION_UNAVAILABLE',
        );
      } finally {
        await dbHandle.db.execute(sql`DELETE FROM channels WHERE id IN (${chMigrated.id}, ${chUnmigrated.id})`);
      }
    });
  });

  // =========================================================================
  // Group C: Pairing Race, Group @Bot RBAC, /invite & /deploy Approval +
  //          Idempotency, Bot Self-Echo, Cross-Replica Revoke Abort
  // =========================================================================
  describe('Group C: Pairing Race, Group RBAC, /invite & /deploy Approval + Idempotency, Self-Echo & Revoke Abort', () => {
    it('enforces mandatory DM pairing, 10-way concurrent PG claimPairing race (1 winner), group @Bot RBAC, owner-only /invite & /deploy (publish+stop approvals + button dedup), bot self-echo drop, and cross-replica revoke abort', async () => {
      const cipher = new ChannelCredentialCipher({
        AUTH_MODE: 'oidc',
        ALLOW_INSECURE_DEV_AUTH: false,
        NODE_ENV: 'production',
        APP_DEPLOYMENT_MODE: 'cloud',
        CHANNEL_CREDENTIAL_ENCRYPTION_KEY: `v1:${KEK_V1}`,
      });
      const store = createPgChannelStore(dbHandle.db, cipher);
      const coordA = createRedisChannelCoordinator(redis, eventBus, 'replica-c-a');
      const coordB = createRedisChannelCoordinator(redis, eventBus, 'replica-c-b');

      const channel = await store.create({
        id: randomUUID(),
        workspaceId: ownerA.workspaceId,
        ownerId: ownerA.userId,
        platform: 'feishu',
        name: 'Router Test Feishu',
        enabled: true,
        transport: 'feishu_ws',
        config: normalizeChannelConfig('feishu', {
          domain: 'feishu',
          accessPolicy: 'pairing',
          allowedSenders: [],
          collaboratorSenders: [],
          groupRequireMention: true,
          allowWebDeploy: true,
          requireDeployApproval: true,
        }),
        credentials: { appId: 'cli_router_c', appSecret: 'secret_router_c_1234567890' },
        botIdentity: { botId: 'ou_bot_self_id', botName: 'Odi Bot' },
        webhookSecretHash: null,
      });

      const sentReplies: OutboundChannelMessage[] = [];
      let runnerCalls = 0;
      let abortedTurnCount = 0;
      let turnStartedResolve: (() => void) | null = null;
      const turnStarted = new Promise<void>((resolve) => {
        turnStartedResolve = resolve;
      });
      let turnAbortedResolve: (() => void) | null = null;
      const turnAborted = new Promise<void>((resolve) => {
        turnAbortedResolve = resolve;
      });

      const approvalCalls: Array<{ action: 'deploy' | 'unpublish'; project: string; mode: string }> = [];
      const publicationChanges: Array<{ projectId: string; action: 'publish' | 'stop' }> = [];

      const { channelDeploy: deployPort } = createCloudChannelAdapters({
        cloudBridgeEnabled: false,
        loadBridge: async () => {
          throw new Error('Bridge not used in deploy test');
        },
        resolveChannelSession: () => undefined,
        resolveTrackingActor: async () => undefined,
        authStore,
        authMode: 'oidc',
        assets: {
          openAssetVersionFile: async () => {
            throw new Error('Asset open not used');
          },
        },
        appOrigin: 'https://cloud.opendesign.test',
        publication: {
          async change(_actor, projectId, action) {
            publicationChanges.push({ projectId, action });
            return { publication: { status: action === 'publish' ? 'live' : 'stopped', url: 'https://live.test/p1' } };
          },
          async status() {
            return { active: { status: 'live', url: 'https://live.test/p1' } };
          },
        },
        publishApprovals: {
          async require(_origin, input) {
            approvalCalls.push({
              action: input.action,
              project: input.project,
              mode: input.parameters.mode ?? '',
            });
            return {
              approvalUrl: `https://cloud.opendesign.test/approve/${input.action}/${input.project}`,
              message: `Please approve ${input.action} for ${input.project} in browser.`,
            };
          },
        },
      });

      const collaborationPort: ChannelCollaborationPort = {
        async getWorkspaceInviteInfo() {
          return {
            workspaceName: 'Workspace Alpha',
            consoleUrl: 'https://cloud.opendesign.test/team',
          };
        },
      };

      const runner: ChannelSuperAgentRunner = {
        async runTurn(_owner, input) {
          runnerCalls += 1;
          const chatId = input.chatId ?? `chat_${runnerCalls}`;
          if (input.text.includes('LONG_RUNNING_TURN')) {
            assert.ok(input.signal, 'Expected AbortSignal to be forwarded from router to runner.runTurn');
            turnStartedResolve?.();
            await new Promise<void>((resolve) => {
              if (input.signal!.aborted) {
                abortedTurnCount += 1;
                turnAbortedResolve?.();
                resolve();
                return;
              }
              input.signal!.addEventListener('abort', () => {
                abortedTurnCount += 1;
                turnAbortedResolve?.();
                resolve();
              }, { once: true });
            });
            return { chatId, state: 'cancelled', assistantText: '', artifacts: [], approvals: [] };
          }
          return {
            chatId,
            state: 'idle',
            assistantText: `Handled: ${input.text}`,
            artifacts: [{ id: 'art_game_deploy_1', kind: 'game-project', projectId: 'proj_game_deploy_1', title: 'Space Pong' }],
            approvals: [],
          };
        },
        async stopTurn() {},
        async answerApproval(_owner, chatId) {
          return { chatId, state: 'idle', assistantText: 'Approved', artifacts: [], approvals: [] };
        },
        async getChat(_owner, chatId) {
          return {
            chatId,
            state: 'idle',
            assistantText: '',
            artifacts: [{ id: 'art_game_deploy_1', kind: 'game-project', projectId: 'proj_game_deploy_1', title: 'Space Pong' }],
            approvals: [],
          };
        },
      };

      const fakeAdapter = {
        ...getChannelAdapter('feishu'),
        async sendMessage(_ch: DecryptedChannel, msg: OutboundChannelMessage) {
          sentReplies.push(msg);
          return { messageId: `msg_${sentReplies.length}` };
        },
      };

      const router = createChannelRouter({
        store,
        coordinator: coordA,
        runner,
        deploy: deployPort,
        collaboration: collaborationPort,
        publicOrigin: 'https://cloud.opendesign.test',
      });

      // Subscribe replica A to `revoke` sync events and invoke real router.abortChannelTurns
      const unsubSync = await coordA.subscribeSync((msg) => {
        if (msg.channelId === channel.id && msg.action === 'revoke') {
          router.abortChannelTurns(msg.channelId);
        }
      });

      try {
        // 1. First DM from unpaired user -> mandatory pairing, 0 runner calls
        const dmUnpaired = await router.handleInbound(
          channel,
          {
            channelId: channel.id,
            platform: 'feishu',
            eventId: 'evt_dm_unpaired_1',
            chatId: 'oc_dm_1',
            threadKey: 'oc_dm_1',
            senderId: 'ou_owner_sender',
            senderName: 'Alice Owner',
            chatType: 'dm',
            isMentioned: true,
            text: 'hello odi',
          },
          { adapter: fakeAdapter },
        );
        assert.equal(dmUnpaired.handled, false);
        assert.equal(dmUnpaired.ignoredReason, 'pairing_required');
        assert.equal(runnerCalls, 0);

        // 2. Real PG16 10-way concurrent claimPairing race -> strictly 1 winner, 9 losers
        const raceCode = 'RACE1234';
        const racePairing = await store.createPairing({
          channelId: channel.id,
          kind: 'collaborator_invite',
          code: raceCode,
          role: 'collaborator',
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        });
        assert.ok(store.claimPairing, 'PG channel store must implement atomic claimPairing');
        const raceResults = await Promise.all(
          Array.from({ length: 10 }, () => store.claimPairing!(channel.id, racePairing.id)),
        );
        const winners = raceResults.filter((r) => r !== null);
        assert.equal(winners.length, 1, 'Exactly 1 of 10 concurrent claimPairing calls must win');

        // 3. Expired pairing code rejected
        const expiredCode = 'EXPD9999';
        const expiredPairing = await store.createPairing({
          channelId: channel.id,
          kind: 'collaborator_invite',
          code: expiredCode,
          role: 'collaborator',
          expiresAt: new Date(Date.now() - 10_000).toISOString(),
        });
        const expiredClaim = await store.claimPairing!(channel.id, expiredPairing.id);
        assert.equal(expiredClaim, null, 'Expired pairing code must be rejected');

        // Approve Alice as owner (via pairing approval -> allowedSenders) and enroll Bob as collaborator via /join
        const ownerPending = await store.findPendingPairingBySender(channel.id, 'ou_owner_sender');
        assert.ok(ownerPending, 'Expected pending pairing request created by first DM');
        assert.ok(await store.claimPairing!(channel.id, ownerPending!.id));
        await store.update(
          { workspaceId: ownerA.workspaceId, ownerId: ownerA.userId },
          channel.id,
          {
            config: {
              ...channel.config,
              allowedSenders: ['ou_owner_sender'],
            },
          },
        );

        const collabCode = 'CLAB2222';
        await store.createPairing({
          channelId: channel.id,
          kind: 'collaborator_invite',
          code: collabCode,
          role: 'collaborator',
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        });
        let activeChannel = (await store.getByIdPublic(channel.id))!;
        const joinRes = await router.handleInbound(
          activeChannel,
          {
            channelId: channel.id,
            platform: 'feishu',
            eventId: 'evt_bob_join',
            chatId: 'oc_dm_bob',
            threadKey: 'oc_dm_bob',
            senderId: 'ou_collab_sender',
            senderName: 'Bob Collab',
            chatType: 'dm',
            isMentioned: true,
            text: `/join ${collabCode}`,
          },
          { adapter: fakeAdapter },
        );
        assert.equal(joinRes.handled, true);
        activeChannel = (await store.getByIdPublic(channel.id))!;
        assert.equal(activeChannel.config.allowedSenders.includes('ou_collab_sender'), true);
        assert.equal((activeChannel.config.collaboratorSenders ?? []).includes('ou_collab_sender'), true);

        // 4. Bot self-echo dropped
        const echoRes = await router.handleInbound(
          activeChannel,
          {
            channelId: channel.id,
            platform: 'feishu',
            eventId: 'evt_bot_echo_1',
            chatId: 'oc_group_1',
            threadKey: 'oc_group_1',
            senderId: 'ou_bot_self_id',
            chatType: 'group',
            isMentioned: true,
            text: 'echo from myself',
          },
          { adapter: fakeAdapter },
        );
        assert.equal(echoRes.handled, false);
        assert.equal(echoRes.ignoredReason, 'bot_echo');

        // 5. Group chat: non-mentioned ignored, @Bot mentioned routed
        const notMentionedRes = await router.handleInbound(
          activeChannel,
          {
            channelId: channel.id,
            platform: 'feishu',
            eventId: 'evt_group_nomention',
            chatId: 'oc_group_1',
            threadKey: 'oc_group_1',
            senderId: 'ou_owner_sender',
            chatType: 'group',
            isMentioned: false,
            text: 'chatting among humans',
          },
          { adapter: fakeAdapter },
        );
        assert.equal(notMentionedRes.handled, false);
        assert.equal(notMentionedRes.ignoredReason, 'mention_required');

        const mentionedRes = await router.handleInbound(
          activeChannel,
          {
            channelId: channel.id,
            platform: 'feishu',
            eventId: 'evt_group_mentioned',
            chatId: 'oc_group_1',
            threadKey: 'oc_group_1',
            senderId: 'ou_owner_sender',
            chatType: 'group',
            isMentioned: true,
            text: 'build a pixel pong game',
          },
          { adapter: fakeAdapter },
        );
        assert.equal(mentionedRes.handled, true);
        assert.equal(runnerCalls, 1);

        // 6. Collaborator blocked on /invite, /deploy publish, /deploy stop
        const repliesBefore = sentReplies.length;
        const collabInviteRes = await router.handleInbound(
          activeChannel,
          {
            channelId: channel.id,
            platform: 'feishu',
            eventId: 'evt_collab_invite',
            chatId: 'oc_group_1',
            threadKey: 'oc_group_1',
            senderId: 'ou_collab_sender',
            chatType: 'group',
            isMentioned: true,
            text: '/invite',
          },
          { adapter: fakeAdapter },
        );
        assert.equal(collabInviteRes.ignoredReason, 'forbidden');
        assert.match(sentReplies[repliesBefore]!.text, /owner/i);

        for (const sub of ['publish', 'stop']) {
          const beforeLen = sentReplies.length;
          const collabDeployRes = await router.handleInbound(
            activeChannel,
            {
              channelId: channel.id,
              platform: 'feishu',
              eventId: `evt_collab_deploy_${sub}`,
              chatId: 'oc_group_1',
              threadKey: 'oc_group_1',
              senderId: 'ou_collab_sender',
              chatType: 'group',
              isMentioned: true,
              text: `/deploy ${sub}`,
            },
            { adapter: fakeAdapter },
          );
          assert.equal(collabDeployRes.ignoredReason, 'forbidden');
          assert.match(sentReplies[beforeLen]!.text, /owner/i);
        }
        assert.equal(approvalCalls.length, 0);
        assert.equal(publicationChanges.length, 0);

        // 7. Owner /invite succeeds and generates an invite code + workspace console URL
        const inviteBefore = sentReplies.length;
        await router.handleInbound(
          activeChannel,
          {
            channelId: channel.id,
            platform: 'feishu',
            eventId: 'evt_owner_invite',
            chatId: 'oc_group_1',
            threadKey: 'oc_group_1',
            senderId: 'ou_owner_sender',
            chatType: 'group',
            isMentioned: true,
            text: '/invite',
          },
          { adapter: fakeAdapter },
        );
        assert.match(sentReplies[inviteBefore]!.text, /\/join\s+[A-Z0-9]{8}/);
        assert.match(sentReplies[inviteBefore]!.text, /Workspace Alpha/);

        // 8. Owner /deploy publish AND /deploy stop BOTH require browser approval
        await router.handleInbound(
          activeChannel,
          {
            channelId: channel.id,
            platform: 'feishu',
            eventId: 'evt_owner_deploy_publish',
            chatId: 'oc_group_1',
            threadKey: 'oc_group_1',
            senderId: 'ou_owner_sender',
            chatType: 'group',
            isMentioned: true,
            text: '/deploy publish',
          },
          { adapter: fakeAdapter },
        );
        await router.handleInbound(
          activeChannel,
          {
            channelId: channel.id,
            platform: 'feishu',
            eventId: 'evt_owner_deploy_stop',
            chatId: 'oc_group_1',
            threadKey: 'oc_group_1',
            senderId: 'ou_owner_sender',
            chatType: 'group',
            isMentioned: true,
            text: '/deploy stop',
          },
          { adapter: fakeAdapter },
        );
        assert.equal(approvalCalls.length, 2);
        assert.equal(approvalCalls[0]!.action, 'deploy');
        assert.equal(approvalCalls[1]!.action, 'unpublish');
        assert.equal(publicationChanges.length, 0, 'Both publish and stop must pause for approval before mutating publication');

        // 9. Interactive deploy button idempotency (second click deduplicated)
        const approvalsBeforeBtn = approvalCalls.length;
        await router.handleInbound(
          activeChannel,
          {
            channelId: channel.id,
            platform: 'feishu',
            eventId: 'evt_btn_deploy_1',
            chatId: 'oc_group_1',
            threadKey: 'oc_group_1',
            senderId: 'ou_owner_sender',
            chatType: 'group',
            isMentioned: true,
            text: '/deploy publish',
            interactionAction: { kind: 'deploy', targetId: 'publish' },
          },
          { adapter: fakeAdapter },
        );
        const dupBtnRes = await router.handleInbound(
          activeChannel,
          {
            channelId: channel.id,
            platform: 'feishu',
            eventId: 'evt_btn_deploy_2',
            chatId: 'oc_group_1',
            threadKey: 'oc_group_1',
            senderId: 'ou_owner_sender',
            chatType: 'group',
            isMentioned: true,
            text: '/deploy publish',
            interactionAction: { kind: 'deploy', targetId: 'publish' },
          },
          { adapter: fakeAdapter },
        );
        assert.equal(approvalCalls.length, approvalsBeforeBtn + 1, 'Duplicate interactive deploy button click must be deduplicated');
        assert.match(dupBtnRes.replies[0]?.text ?? '', /already been submitted|无需重复/i);

        // 10. Cross-replica Redis `og:channel:sync` `revoke` aborts in-flight Turn AbortController
        const longTurnPromise = router.handleInbound(
          activeChannel,
          {
            channelId: channel.id,
            platform: 'feishu',
            eventId: 'evt_long_running_turn',
            chatId: 'oc_dm_1',
            threadKey: 'oc_dm_1',
            senderId: 'ou_owner_sender',
            chatType: 'dm',
            isMentioned: true,
            text: 'LONG_RUNNING_TURN',
          },
          { adapter: fakeAdapter },
        );
        await turnStarted;
        await coordB.publishSync({ channelId: channel.id, action: 'revoke' });
        await Promise.race([
          turnAborted,
          new Promise((_, rej) => setTimeout(() => rej(new Error('Timed out waiting for cross-replica revoke abort')), 5_000)),
        ]);
        await longTurnPromise;
        assert.equal(abortedTurnCount, 1);
      } finally {
        await unsubSync();
        await dbHandle.db.execute(sql`DELETE FROM channels WHERE id = ${channel.id}`);
      }
    });
  });

  // =========================================================================
  // Group D: SSRF, 302 Redirect, DNS Rebinding, 20MB -> 15MB Cutoff & Timeout
  // =========================================================================
  describe('Group D: SSRF, 302 Redirect, DNS Rebinding, 20MB Chunked 15MB Cutoff & 15s Timeout', () => {
    it('blocks private/loopback/IMDS/CGNAT/IPv6/302/DNS-rebinding, truncates 20MB stream at 15MB, and enforces timeout', async () => {
      assert.equal(DEFAULT_CHANNEL_ATTACHMENT_TIMEOUT_MS, 15_000);
      const fixture = await createSsrfOomFixture({
        oomTotalBytes: 20 * 1024 * 1024,
        slowDripDurationMs: 30_000,
        slowDripIntervalMs: 100,
      });
      try {
        // 1. Non-HTTPS blocked + direct SSRF targets blocked immediately
        await assert.rejects(
          () => downloadInboundAttachment(`http://127.0.0.1:${fixture.port}/internal/secret`),
          /HTTPS/i,
        );
        const blockedUrls = [
          `https://127.0.0.1:${fixture.port}/internal/secret`,
          'https://169.254.169.254/latest/meta-data/',
          'https://10.0.0.1/internal',
          'https://172.16.0.1/internal',
          'https://192.168.1.1/internal',
          'https://[::1]/internal',
          'https://100.64.0.1/cgnat',
        ];
        for (const target of blockedUrls) {
          await assert.rejects(
            () => downloadInboundAttachment(target),
            /SSRF|private|loopback|blocked|host|IP/i,
            `Expected SSRF block for ${target}`,
          );
        }

        // 2. 302 redirect to loopback & IMDS blocked with 0 internal hits
        const redirectDns = createMockDnsLookup({
          'public-cdn.test': ['93.184.216.34'],
        });
        const routedRedirectFetch: typeof fetch = (input, init) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
          const rewritten = url.replace('https://public-cdn.test', fixture.baseUrl);
          return fetch(rewritten, init);
        };
        const isRedirectOrSsrfRejection = (err: unknown): boolean => {
          const e = err as { message?: string; cause?: { message?: string } };
          const combined = `${e?.message ?? ''} ${e?.cause?.message ?? ''}`;
          return /SSRF|private|loopback|blocked|redirect|HTTPS/i.test(combined);
        };
        await assert.rejects(
          () =>
            downloadInboundAttachment('https://public-cdn.test/redirect/loopback', {
              dnsLookup: redirectDns.lookupAll,
              fetchImpl: routedRedirectFetch,
            }),
          isRedirectOrSsrfRejection,
        );
        await assert.rejects(
          () =>
            downloadInboundAttachment('https://public-cdn.test/redirect/metadata', {
              dnsLookup: redirectDns.lookupAll,
              fetchImpl: routedRedirectFetch,
            }),
          isRedirectOrSsrfRejection,
        );

        // 3. DNS rebinding (1st lookup public IP -> 2nd lookup 127.0.0.1) blocked before connecting
        const rebindDns = createMockDnsLookup({
          'rebind.evil.test': ['93.184.216.34', '127.0.0.1'],
        });
        await assert.rejects(
          () =>
            downloadInboundAttachment('https://rebind.evil.test/internal/secret', {
              dnsLookup: rebindDns.lookupAll,
              fetchImpl: (input, init) => {
                const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
                return fetch(url.replace('https://rebind.evil.test', fixture.baseUrl), init);
              },
            }),
          /SSRF|private|loopback|blocked/i,
        );
        assert.equal(fixture.getState().internalHits, 0, 'Internal secret endpoint must have 0 hits across all SSRF tests');

        // 4. 20MB chunked OOM stream cut off strictly at 15MB
        const publicDns = createMockDnsLookup({ 'files.cdn.test': ['93.184.216.34'] });
        const publicFetch: typeof fetch = (input, init) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
          return fetch(url.replace('https://files.cdn.test', fixture.baseUrl), init);
        };
        await assert.rejects(
          () =>
            downloadInboundAttachment('https://files.cdn.test/stream/oom-20mb', {
              dnsLookup: publicDns.lookupAll,
              fetchImpl: publicFetch,
              maxBytes: 15 * 1024 * 1024,
            }),
          /exceeds|too large|15|size/i,
        );
        await waitUntil(() => fixture.getState().oomSessions.length > 0, 3_000, 50, 'oom session recorded');
        const oomSession = fixture.getState().oomSessions[0]!;
        assert.equal(oomSession.completed, false, '20MB stream must be aborted before completion');
        assert.ok(oomSession.bytesSent < 20 * 1024 * 1024, `Expected cutoff below 20MB, sent ${oomSession.bytesSent}`);

        // 5. Slow-drip stream aborted cleanly on timeout
        const startedAt = Date.now();
        await assert.rejects(
          () =>
            downloadInboundAttachment('https://files.cdn.test/stream/slow-drip', {
              dnsLookup: publicDns.lookupAll,
              fetchImpl: publicFetch,
              timeoutMs: 600,
            }),
          /abort|timed?\s*out/i,
        );
        const elapsedMs = Date.now() - startedAt;
        assert.ok(elapsedMs < 5_000, `Expected slow-drip timeout abort quickly, took ${elapsedMs}ms`);
      } finally {
        await fixture.close();
      }
    });
  });

  // =========================================================================
  // Group E: Tri-Platform Pure-Outbound WS Full E2E + 429 Retry-After
  // =========================================================================
  describe('Group E: Tri-Platform Pure-Outbound WS Full E2E + 429 Retry-After Backoff', () => {
    it('runs Feishu PBBP2 WS + Card 2.0 + 230099 downgrade + non-text 0-token notice + 429 Retry-After', async () => {
      clearFeishuTokenCache();
      const feishuSim = await createFeishuSimulator();
      const routedFetch = feishuSim.createRoutedFetch();
      const adapter = getChannelAdapter('feishu');
      const receivedEvents: Array<{ text: string; contextMeta?: Record<string, unknown> }> = [];
      let nonTextRunnerCalls = 0;
      const cipherE = new ChannelCredentialCipher({
        AUTH_MODE: 'oidc',
        ALLOW_INSECURE_DEV_AUTH: false,
        NODE_ENV: 'production',
        APP_DEPLOYMENT_MODE: 'cloud',
        CHANNEL_CREDENTIAL_ENCRYPTION_KEY: `v1:${KEK_V1}`,
      });
      const storeE = createPgChannelStore(dbHandle.db, cipherE);
      const coordE = createRedisChannelCoordinator(redis, eventBus, 'replica-e-feishu');
      let persistedFeishuId: string | null = null;
      let transport: Awaited<ReturnType<NonNullable<typeof adapter.startTransport>>> | undefined;
      try {
        const persistedFeishu = await storeE.create({
          id: randomUUID(),
          workspaceId: ownerA.workspaceId,
          ownerId: ownerA.userId,
          platform: 'feishu',
          name: 'Sim Feishu Persisted',
          enabled: true,
          transport: 'feishu_ws',
          config: normalizeChannelConfig('feishu', { domain: 'feishu', accessPolicy: 'pairing', allowedSenders: ['ou_user_1'] }),
          credentials: { appId: 'cli_sim_feishu', appSecret: 'sec_sim_feishu_1234567890' },
          botIdentity: { botId: feishuSim.botOpenId, botName: 'Odi Feishu' },
          webhookSecretHash: null,
        });
        persistedFeishuId = persistedFeishu.id;

        const routerE = createChannelRouter({
          store: storeE,
          coordinator: coordE,
          runner: {
            async runTurn(_owner, input) {
              nonTextRunnerCalls += 1;
              return { chatId: input.chatId ?? 'c_feishu', state: 'idle', assistantText: `Echo: ${input.text}`, artifacts: [], approvals: [] };
            },
            async stopTurn() {},
            async answerApproval(_o, chatId) {
              return { chatId, state: 'idle', assistantText: '', artifacts: [], approvals: [] };
            },
            async getChat() {
              return null;
            },
          },
          publicOrigin: 'https://cloud.opendesign.test',
          fetchImpl: routedFetch,
        });

        transport = await adapter.startTransport!(
          persistedFeishu,
          {
            onInbound: async (evt) => {
              receivedEvents.push({ text: evt.text, contextMeta: evt.contextMeta });
              await routerE.handleInbound(persistedFeishu, evt, { adapter });
            },
          },
          { fetchImpl: routedFetch },
        );
        await feishuSim.waitForWsConnection(5_000);

        // 1. PBBP2 text event & <3s ACK
        const textPush = feishuSim.pushMessageEvent({
          chatId: 'oc_feishu_chat_1',
          senderOpenId: 'ou_user_1',
          text: 'hello feishu ws',
          chatType: 'p2p',
        });
        const ack = await feishuSim.waitForAck(textPush.seqId, 3_000);
        assert.equal(ack.within3s, true);
        await waitUntil(() => nonTextRunnerCalls >= 1, 3_000, 30, 'feishu text event routed');

        // 2. Non-text (image) event triggers 0-token friendly notice & does NOT invoke LLM/runner
        const runnerCallsBeforeImg = nonTextRunnerCalls;
        const beforeNonTextCalls = feishuSim.getApiCalls().length;
        const imgPush = feishuSim.pushNonTextEvent({
          chatId: 'oc_feishu_chat_1',
          senderOpenId: 'ou_user_1',
          messageType: 'image',
          chatType: 'p2p',
        });
        const imgAck = await feishuSim.waitForAck(imgPush.seqId, 3_000);
        assert.equal(imgAck.within3s, true);
        await waitUntil(
          () => feishuSim.getApiCalls().slice(beforeNonTextCalls).some((c) => c.path.includes('/im/v1/messages')),
          3_000,
          30,
          'feishu non-text friendly reply',
        );
        assert.equal(nonTextRunnerCalls, runnerCallsBeforeImg, 'Non-text image event must not dispatch to runner/LLM (0 tokens)');
        assert.equal(receivedEvents.some((e) => e.contextMeta?.nonTextAttachment === true), true);

        // 3. Card 2.0 + ErrCode 230099 downgrade to plain text
        feishuSim.injectCardError230099(1, 230099);
        const beforeCardCalls = feishuSim.getApiCalls().length;
        const sendRes = await adapter.sendMessage(
          persistedFeishu,
          {
            chatId: 'oc_feishu_chat_1',
            title: 'Odi Card',
            text: 'Card body content',
            forceCard: true,
          },
          routedFetch,
        );
        assert.ok(sendRes.messageId);
        const cardCalls = feishuSim.getApiCalls().slice(beforeCardCalls).filter((c) => c.path.includes('/im/v1/messages'));
        assert.equal(cardCalls.length, 2, 'Expected initial interactive card (230099) + plain-text downgrade');
        assert.equal((cardCalls[0]!.body as Record<string, unknown>).msg_type, 'interactive');
        assert.equal((cardCalls[1]!.body as Record<string, unknown>).msg_type, 'text');

        // 4. 429 Retry-After backoff
        feishuSim.injectRateLimit429(1, 0);
        const before429Calls = feishuSim.getApiCalls().length;
        const retryRes = await adapter.sendMessage(
          persistedFeishu,
          { chatId: 'oc_feishu_chat_1', text: 'Retry after 429' },
          routedFetch,
        );
        assert.ok(retryRes.messageId);
        const after429 = feishuSim.getApiCalls().slice(before429Calls).filter((c) => c.path.includes('/im/v1/messages'));
        assert.equal(after429[0]!.statusCode, 429);
        assert.equal(after429[1]!.statusCode, 200);
      } finally {
        await transport?.stop();
        await feishuSim.close();
        if (persistedFeishuId) {
          await dbHandle.db.execute(sql`DELETE FROM channels WHERE id = ${persistedFeishuId}`);
        }
      }
    });

    it('runs Discord Gateway WS IDENTIFY + MESSAGE_CREATE + INTERACTION_CREATE + >2000 chunking + 429 Retry-After', async () => {
      const discordSim = await createDiscordSimulator();
      const routedFetch = discordSim.createRoutedFetch();
      const adapter = getChannelAdapter('discord');
      const channel: DecryptedChannel = {
        id: 'ch_sim_discord',
        workspaceId: ownerA.workspaceId,
        ownerId: ownerA.userId,
        platform: 'discord',
        name: 'Sim Discord',
        enabled: true,
        transport: 'discord_gateway',
        config: normalizeChannelConfig('discord', {}),
        credentialsKeyVersion: 1,
        credentialsEncrypted: 'stub',
        webhookSecretHash: null,
        botIdentity: { botId: discordSim.botUserId, botName: 'Odi Discord' },
        status: 'connected',
        lastError: null,
        lastConnectedAt: null,
        lastEventAt: null,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        credentials: { botToken: 'sim_discord_bot_token_12345' },
      };

      const receivedEvents: Array<{ text: string; interactionAction?: { kind: string; targetId?: string } }> = [];
      let transport: Awaited<ReturnType<NonNullable<typeof adapter.startTransport>>> | undefined;
      try {
        transport = await adapter.startTransport!(
          channel,
          {
            onInbound: async (evt) => {
              receivedEvents.push({ text: evt.text, interactionAction: evt.interactionAction });
            },
          },
          { fetchImpl: routedFetch },
        );
        await discordSim.waitForIdentify(5_000);
        assert.ok(discordSim.getIdentifies().length >= 1);

        // MESSAGE_CREATE
        discordSim.pushMessageCreate({
          channelId: '999001',
          guildId: '888001',
          authorId: '777001',
          content: 'create a racing game',
          mentionBot: true,
        });
        await waitUntil(() => receivedEvents.length >= 1, 3_000, 30, 'discord MESSAGE_CREATE');
        assert.equal(receivedEvents[0]!.text, 'create a racing game');

        // INTERACTION_CREATE (component button)
        discordSim.pushInteractionCreate({
          channelId: '999001',
          guildId: '888001',
          userId: '777001',
          type: 3,
          customId: 'deploy:publish',
        });
        await waitUntil(() => receivedEvents.length >= 2, 3_000, 30, 'discord INTERACTION_CREATE');
        assert.deepEqual(receivedEvents[1]!.interactionAction, { kind: 'deploy', targetId: 'publish' });

        // >2000 char message chunking
        const beforeChunk = discordSim.getRestCalls().length;
        const longText = 'D'.repeat(4300);
        await adapter.sendMessage(channel, { chatId: '999001', text: longText }, routedFetch);
        const chunkCalls = discordSim.getRestCalls().slice(beforeChunk).filter((c) => c.path.includes('/messages'));
        assert.ok(chunkCalls.length >= 3, `Expected >=3 chunks for 4300 chars, got ${chunkCalls.length}`);
        for (const call of chunkCalls) {
          const content = String((call.body as Record<string, unknown>).content ?? '');
          assert.ok(content.length <= 2000, `Discord chunk exceeded 2000 chars: ${content.length}`);
        }

        // 429 Retry-After backoff
        discordSim.injectRateLimit429(1, 0);
        const before429 = discordSim.getRestCalls().length;
        await adapter.sendMessage(channel, { chatId: '999001', text: 'discord 429 test' }, routedFetch);
        const after429 = discordSim.getRestCalls().slice(before429).filter((c) => c.path.includes('/messages'));
        assert.equal(after429[0]!.statusCode, 429);
        assert.equal(after429[1]!.statusCode, 200);
      } finally {
        await transport?.stop();
        await discordSim.close();
      }
    });

    it('runs Slack Socket Mode WS envelope_id ACK + app_mention + interactive + >3900 chunking + 429 Retry-After', async () => {
      const slackSim = await createSlackSimulator();
      const routedFetch = slackSim.createRoutedFetch();
      const adapter = getChannelAdapter('slack');
      const channel: DecryptedChannel = {
        id: 'ch_sim_slack',
        workspaceId: ownerA.workspaceId,
        ownerId: ownerA.userId,
        platform: 'slack',
        name: 'Sim Slack',
        enabled: true,
        transport: 'slack_socket_mode',
        config: normalizeChannelConfig('slack', {}),
        credentialsKeyVersion: 1,
        credentialsEncrypted: 'stub',
        webhookSecretHash: null,
        botIdentity: { botId: slackSim.botUserId, botName: 'Odi Slack' },
        status: 'connected',
        lastError: null,
        lastConnectedAt: null,
        lastEventAt: null,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        credentials: {
          botToken: ['xoxb', 'sim', 'slack', 'token', '12345'].join('-'),
          appToken: ['xapp', '1', 'sim', 'slack', 'app', 'token', '67890'].join('-'),
        },
      };

      const receivedEvents: Array<{ text: string; interactionAction?: { kind: string; targetId?: string } }> = [];
      let transport: Awaited<ReturnType<NonNullable<typeof adapter.startTransport>>> | undefined;
      try {
        transport = await adapter.startTransport!(
          channel,
          {
            onInbound: async (evt) => {
              receivedEvents.push({ text: evt.text, interactionAction: evt.interactionAction });
            },
          },
          { fetchImpl: routedFetch },
        );
        await slackSim.waitForWsConnection(1, 5_000);
        assert.ok(slackSim.getConnectionsOpenCount() >= 1);

        // app_mention + envelope_id ACK
        const mention = slackSim.pushAppMention({
          channel: 'C01SIMCHAN',
          user: 'U01HUMAN',
          text: 'ship the trailer',
        });
        const mentionAck = await slackSim.waitForEnvelopeAck(mention.envelopeId, 3_000);
        assert.equal(mentionAck.envelopeId, mention.envelopeId);
        await waitUntil(() => receivedEvents.length >= 1, 3_000, 30, 'slack app_mention');
        assert.equal(receivedEvents[0]!.text, 'ship the trailer');

        // interactive block_actions + envelope_id ACK
        const inter = slackSim.pushInteractive({
          channel: 'C01SIMCHAN',
          user: 'U01HUMAN',
          kind: 'approve',
          targetId: 'apr_42',
        });
        const interAck = await slackSim.waitForEnvelopeAck(inter.envelopeId, 3_000);
        assert.equal(interAck.envelopeId, inter.envelopeId);
        await waitUntil(() => receivedEvents.length >= 2, 3_000, 30, 'slack interactive');
        assert.deepEqual(receivedEvents[1]!.interactionAction, { kind: 'approve', targetId: 'apr_42' });

        // >3900 char chunking
        const beforeChunk = slackSim.getApiCalls().length;
        const longSlack = 'S'.repeat(8200);
        await adapter.sendMessage(channel, { chatId: 'C01SIMCHAN', text: longSlack }, routedFetch);
        const postCalls = slackSim.getApiCalls().slice(beforeChunk).filter((c) => c.path === '/api/chat.postMessage');
        assert.ok(postCalls.length >= 3, `Expected >=3 Slack chunks for 8200 chars, got ${postCalls.length}`);
        for (const call of postCalls) {
          const text = String((call.body as Record<string, unknown>).text ?? '');
          assert.ok(text.length <= 3900, `Slack chunk exceeded 3900 chars: ${text.length}`);
        }

        // 429 Retry-After backoff
        slackSim.injectRateLimit429(1, 0);
        const before429 = slackSim.getApiCalls().length;
        await adapter.sendMessage(channel, { chatId: 'C01SIMCHAN', text: 'slack 429 test' }, routedFetch);
        const after429 = slackSim.getApiCalls().slice(before429).filter((c) => c.path === '/api/chat.postMessage');
        assert.equal(after429[0]!.statusCode, 429);
        assert.equal(after429[1]!.statusCode, 200);
      } finally {
        await transport?.stop();
        await slackSim.close();
      }
    });
  });

  // =========================================================================
  // Group F: Real Dual OS Subprocess worker-channels.ts HA
  // =========================================================================
  describe('Group F: Real Dual OS Subprocess worker-channels.ts HA', () => {
    it('fails closed without KEK, enforces single-active Redis lease across 2 real OS subprocesses, hands over <=20s on SIGTERM, and delivers durable callback once after SIGKILL', async () => {
      // 1. Fail-closed startup without KEK
      const badWorker = env.spawnReplica({
        name: 'worker-no-kek',
        scriptPath: WORKER_CHANNELS_SCRIPT,
        env: {
          NODE_ENV: 'production',
          PORT: '0',
          DATABASE_URL: env.databaseUrl,
          REDIS_URL: env.redisUrl,
          CHANNEL_CREDENTIAL_ENCRYPTION_KEY: '',
          CHANNEL_CREDENTIAL_ENCRYPTION_KEYS: '',
        },
      });
      const badExit = await badWorker.waitForExit(10_000);
      assert.notEqual(badExit.code, 0, 'worker-channels must exit non-zero when KEK is missing');

      // 2. Seed an enabled Feishu channel in real PG16 pointing to local FeishuSimulator
      const feishuSim = await createFeishuSimulator();
      const cipher = new ChannelCredentialCipher({
        AUTH_MODE: 'oidc',
        ALLOW_INSECURE_DEV_AUTH: false,
        NODE_ENV: 'production',
        APP_DEPLOYMENT_MODE: 'cloud',
        CHANNEL_CREDENTIAL_ENCRYPTION_KEY: `v1:${KEK_V1}`,
      });
      const store = createPgChannelStore(dbHandle.db, cipher);
      const haChannel = await store.create({
        id: randomUUID(),
        workspaceId: ownerA.workspaceId,
        ownerId: ownerA.userId,
        platform: 'feishu',
        name: 'HA Dual Process Feishu',
        enabled: true,
        transport: 'feishu_ws',
        config: normalizeChannelConfig('feishu', { domain: 'feishu' }),
        credentials: { appId: 'cli_ha_dual', appSecret: 'sec_ha_dual_1234567890' },
        botIdentity: null,
        webhookSecretHash: null,
      });

      // Local callback receiver HTTP server to prove single durable callback delivery
      const receivedCallbacks: Array<{ deliveryId: string; workerId: string; payload: unknown }> = [];
      let blockCallbackFirstWorkerId: string | null = null;
      let holdCallbackRelease: (() => void) | null = null;
      let callbackHitActiveResolve: (() => void) | null = null;
      const callbackHitActive = new Promise<void>((resolve) => {
        callbackHitActiveResolve = resolve;
      });

      const callbackServer = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', (c) => chunks.push(Buffer.from(c)));
        req.on('end', () => {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
            deliveryId: string;
            workerId: string;
            payload: unknown;
          };
          if (blockCallbackFirstWorkerId && body.workerId === blockCallbackFirstWorkerId) {
            // Hold connection open while we SIGKILL the active worker mid-flight
            callbackHitActiveResolve?.();
            holdCallbackRelease = () => {
              if (!res.writableEnded) {
                res.writeHead(500);
                res.end();
              }
            };
            return;
          }
          receivedCallbacks.push(body);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
        });
      });
      await new Promise<void>((resolve) => callbackServer.listen(0, '127.0.0.1', () => resolve()));
      const cbPort = (callbackServer.address() as AddressInfo).port;
      const callbackUrl = `http://127.0.0.1:${cbPort}/callback`;

      const workerBaseEnv = (instanceId: string) => ({
        NODE_ENV: 'production',
        PORT: '0',
        WORKER_ROLE: 'channels',
        DATABASE_URL: env.databaseUrl,
        REDIS_URL: env.redisUrl,
        CHANNEL_CREDENTIAL_ENCRYPTION_KEY: `v1:${KEK_V1}`,
        CHANNELS_WORKER_INSTANCE_ID: instanceId,
        CHANNELS_RECONCILE_INTERVAL_MS: '350',
        CHANNELS_LEASE_TTL_MS: '3000',
        CHANNELS_LEASE_RENEW_MS: '900',
        CHANNELS_CALLBACK_POLL_MS: '200',
        CHANNELS_CALLBACK_LOCK_TTL_MS: '1200',
        CHANNELS_CALLBACK_WEBHOOK_URL: callbackUrl,
        CHANNELS_PLATFORM_API_OVERRIDES: JSON.stringify({
          'https://open.feishu.cn': feishuSim.httpBaseUrl,
        }),
      });

      const workers: ReplicaProcessHandle[] = [];
      try {
        const w1 = env.spawnReplica({
          name: 'worker-ha-1',
          scriptPath: WORKER_CHANNELS_SCRIPT,
          env: workerBaseEnv('worker-ha-1'),
        });
        const w2 = env.spawnReplica({
          name: 'worker-ha-2',
          scriptPath: WORKER_CHANNELS_SCRIPT,
          env: workerBaseEnv('worker-ha-2'),
        });
        workers.push(w1, w2);

        const [ready1, ready2] = await Promise.all([
          w1.waitForEvent((e) => e.event === 'worker_channels_ready', 15_000),
          w2.waitForEvent((e) => e.event === 'worker_channels_ready', 15_000),
        ]);
        const port1 = Number(ready1.port);
        const port2 = Number(ready2.port);
        assert.ok(port1 > 0 && port2 > 0 && port1 !== port2);

        // Verify /healthz & /readyz on both real OS subprocesses
        for (const p of [port1, port2]) {
          const hz = await fetchJson(`http://127.0.0.1:${p}/healthz`);
          assert.equal(hz.status, 200);
          assert.equal(hz.body.ok, true);
          const rz = await fetchJson(`http://127.0.0.1:${p}/readyz`);
          assert.equal(rz.status, 200);
          assert.equal(rz.body.ok, true);
        }

        // Wait for single-active Redis lease & WS connection to Feishu simulator
        await feishuSim.waitForWsConnection(10_000);
        type WorkerSlot = { handle: ReplicaProcessHandle; id: string; port: number };
        const slots: { active: WorkerSlot | null; standby: WorkerSlot | null } = {
          active: null,
          standby: null,
        };

        await waitUntil(async () => {
          const [r1, r2] = await Promise.all([
            fetchJson(`http://127.0.0.1:${port1}/readyz`),
            fetchJson(`http://127.0.0.1:${port2}/readyz`),
          ]);
          const c1 = Number((r1.body.channels as { leasedChannels: number }).leasedChannels);
          const c2 = Number((r2.body.channels as { leasedChannels: number }).leasedChannels);
          if (c1 + c2 === 1) {
            if (c1 === 1) {
              slots.active = { handle: w1, id: 'worker-ha-1', port: port1 };
              slots.standby = { handle: w2, id: 'worker-ha-2', port: port2 };
            } else {
              slots.active = { handle: w2, id: 'worker-ha-2', port: port2 };
              slots.standby = { handle: w1, id: 'worker-ha-1', port: port1 };
            }
            return true;
          }
          return false;
        }, 10_000, 150, 'single-active lease across 2 worker subprocesses');

        assert.ok(slots.active && slots.standby);
        const activeWorker = slots.active;
        const standbyWorker = slots.standby;
        const leaseKey = `og:channel:lease:${haChannel.id}`;
        assert.equal(await redis.get(leaseKey), activeWorker.id);

        // Verify lease renewal keeps lease alive past initial renew window
        await new Promise((r) => setTimeout(r, 1_300));
        assert.equal(await redis.get(leaseKey), activeWorker.id);
        const ttlAfterRenew = await redis.pttl(leaseKey);
        assert.ok(ttlAfterRenew > 1_000, `Expected renewed lease TTL > 1000ms, got ${ttlAfterRenew}`);

        // SIGTERM active worker -> graceful releaseLease + standby takes over <=20s
        const failoverStart = Date.now();
        await activeWorker.handle.sendSigterm(10_000);
        await waitUntil(async () => {
          const rz = await fetchJson(`http://127.0.0.1:${standbyWorker.port}/readyz`);
          const leased = Number((rz.body.channels as { leasedChannels: number }).leasedChannels);
          const holder = await redis.get(leaseKey);
          return leased === 1 && holder === standbyWorker.id;
        }, 20_000, 150, 'standby takeover after SIGTERM');
        const failoverMs = Date.now() - failoverStart;
        assert.ok(failoverMs <= 20_000, `SIGTERM failover took ${failoverMs}ms (>20s limit)`);

        // Now spawn a fresh 3rd OS subprocess as new standby, enqueue durable callback,
        // trap callback on current active worker and SIGKILL it mid-flight -> surviving worker recovers & delivers strictly once!
        const w3 = env.spawnReplica({
          name: 'worker-ha-3',
          scriptPath: WORKER_CHANNELS_SCRIPT,
          env: workerBaseEnv('worker-ha-3'),
        });
        workers.push(w3);
        const ready3 = await w3.waitForEvent((e) => e.event === 'worker_channels_ready', 15_000);
        const port3 = Number(ready3.port);

        // Ensure standbyWorker is currently active and w3 is standby
        blockCallbackFirstWorkerId = standbyWorker.id;
        const turnJobPort = createRedisCloudTurnJobPort(redis, { claimLockTtlMs: 1200 });
        const enqueued = await turnJobPort.enqueueCallback!({
          deliveryId: 'dlv_sigkill_recovery_1',
          jobId: 'job_sigkill_1',
          channelId: haChannel.id,
          payload: { text: 'Durable callback after SIGKILL' },
        });
        assert.equal(enqueued.status, 'pending');

        // Wait until either active worker grabs it (blocked) or w3 delivers it directly;
        // if active worker grabbed it, SIGKILL it mid-flight so w3 must recover after lock expiry.
        await Promise.race([
          callbackHitActive,
          waitUntil(() => receivedCallbacks.length === 1, 5_000, 50, 'callback delivered'),
        ]);
        const releaseCallback = holdCallbackRelease as (() => void) | null;
        if (receivedCallbacks.length === 0) {
          await standbyWorker.handle.sendSigkill(5_000);
          releaseCallback?.();
        } else {
          // Still test SIGKILL lease recovery on standbyWorker
          await standbyWorker.handle.sendSigkill(5_000);
        }

        // Verify durable callback delivered strictly once and Redis status is 'delivered'
        await waitUntil(() => receivedCallbacks.length >= 1, 10_000, 100, 'durable callback delivery after SIGKILL');
        // Wait an extra poll cycle to confirm zero duplicate deliveries
        await new Promise((r) => setTimeout(r, 600));
        assert.equal(receivedCallbacks.length, 1, 'Durable callback must be delivered strictly once');
        assert.equal(receivedCallbacks[0]!.deliveryId, 'dlv_sigkill_recovery_1');
        assert.equal(receivedCallbacks[0]!.workerId, 'worker-ha-3');

        const finalCb = await turnJobPort.getCallback!('dlv_sigkill_recovery_1');
        assert.equal(finalCb?.status, 'delivered');

        // Also confirm w3 took over the channel lease after SIGKILL expiry
        await waitUntil(async () => {
          const rz = await fetchJson(`http://127.0.0.1:${port3}/readyz`);
          return Number((rz.body.channels as { leasedChannels: number }).leasedChannels) === 1
            && (await redis.get(leaseKey)) === 'worker-ha-3';
        }, 12_000, 150, 'w3 lease takeover after SIGKILL');
      } finally {
        (holdCallbackRelease as (() => void) | null)?.();
        for (const w of workers) {
          if (w.child.exitCode === null && w.child.signalCode === null) {
            await w.sendSigterm(5_000).catch(() => w.sendSigkill(2_000));
          }
        }
        await new Promise<void>((resolve) => {
          callbackServer.close(() => resolve());
          callbackServer.closeAllConnections?.();
        });
        await feishuSim.close();
        await dbHandle.db.execute(sql`DELETE FROM channels WHERE id = ${haChannel.id}`);
      }
    });
  });

  // =========================================================================
  // Group G: Odi Brain via Fake AMR Gateway, Billing Preflight, Cloud Export
  //          Redaction, PG 90-Day TTL Purge, Looper P1 & 4x Looper P2
  // =========================================================================
  describe('Group G: Odi Brain via Fake AMR Gateway, Billing Preflight, Export Redaction, 90d TTL, Looper P1 & 4x P2', () => {
    let fakeAmr: FakeAmrBillingServer;

    before(async () => {
      fakeAmr = await createFakeAmrBillingServer();
    });

    after(async () => {
      await fakeAmr?.close();
    });

    it('enforces 100% AMR Model Gateway routing (0 direct keys), x-internal-token only (0 Bearer), B-1/B-4/B-2/B-3/B-5/B-6 with 0 retries', async () => {
      // 1. Direct upstream API keys forbidden in cloud mode
      assert.throws(
        () =>
          resolveEnvLlmConfig({
            APP_DEPLOYMENT_MODE: 'cloud',
            OPENAI_API_KEY: ['sk', 'direct', 'forbidden', '123'].join('-'),
            AMR_API_INTERNAL_URL: fakeAmr.baseUrl,
          }),
        (err: unknown) =>
          isCloudError(err) && (err.details as Record<string, unknown> | undefined)?.guardrail === 'cloud_llm_direct_key_forbidden',
      );

      // 2. Cloud LLM config routes strictly to AMR gateway with internal-token authMode
      const llmCfg = resolveEnvLlmConfig({
        APP_DEPLOYMENT_MODE: 'cloud',
        AMR_API_INTERNAL_URL: fakeAmr.baseUrl,
        OPENDESIGN_INTERNAL_API_TOKEN: INTERNAL_TOKEN,
      });
      assert.ok(llmCfg);
      assert.equal(llmCfg!.authMode, 'internal-token');
      assert.equal(llmCfg!.baseUrl, `${fakeAmr.baseUrl}/v1`);

      const alerts: BillingPreflightBlockedEvent[] = [];
      const rawBrain = createHttpLlmBrainPort(() => ({ ...llmCfg!, timeoutMs: 600 }), fetch, { cloudMode: true });
      const gatedBrain = createAmrGatedBrainPort({
        inner: rawBrain,
        amrBaseUrl: fakeAmr.baseUrl,
        internalToken: INTERNAL_TOKEN,
        preflightTimeoutMs: 600,
        onPreflightBlocked: (evt) => alerts.push(evt),
      });

      const baseTurnReq = {
        owner: { workspaceId: ownerA.workspaceId, ownerId: ownerA.userId },
        instructions: 'You are Odi.',
        contextBlock: '',
        history: [],
        userText: 'Hello Odi via AMR!',
        tools: [],
        executeTool: async () => ({ ok: true, output: {} }),
      };

      // B-1: 200 allow -> preflight + 1 LLM completion via AMR gateway
      fakeAmr.reset();
      fakeAmr.setScenario({ scenario: 'B-1', workspaceId: ownerA.workspaceId });
      const b1Res = await gatedBrain.runTurn(baseTurnReq);
      assert.ok(b1Res && b1Res.text.length > 0);
      const b1State = fakeAmr.getState();
      assert.equal(b1State.counts.preflight, 1);
      assert.equal(b1State.counts.completions, 1);
      assert.equal(b1State.headerViolations.length, 0, 'Must use x-internal-token only and 0 Authorization: Bearer');

      // B-4: 403 free tier -> 0 LLM calls
      fakeAmr.reset();
      fakeAmr.setScenario({ scenario: 'B-4', workspaceId: ownerA.workspaceId });
      await assert.rejects(
        () => gatedBrain.runTurn(baseTurnReq),
        (err: unknown) => isCloudError(err) && err.status === 403,
      );
      assert.equal(fakeAmr.getState().counts.completions, 0);

      // B-2: 422 daily limit exceeded -> 0 LLM calls + alert emitted
      fakeAmr.reset();
      alerts.length = 0;
      fakeAmr.setScenario({ scenario: 'B-2', workspaceId: ownerA.workspaceId, statusCode: 422 });
      await assert.rejects(
        () => gatedBrain.runTurn(baseTurnReq),
        (err: unknown) => isCloudError(err) && err.status === 422,
      );
      assert.equal(fakeAmr.getState().counts.completions, 0);
      assert.equal(alerts.length, 1);
      assert.equal(alerts[0]!.reason, 'daily_limit_exceeded');

      // B-3: 402 insufficient balance -> 0 LLM calls + alert emitted
      fakeAmr.reset();
      alerts.length = 0;
      fakeAmr.setScenario({ scenario: 'B-3', workspaceId: ownerA.workspaceId });
      await assert.rejects(
        () => gatedBrain.runTurn(baseTurnReq),
        (err: unknown) => isCloudError(err) && err.status === 402,
      );
      assert.equal(fakeAmr.getState().counts.completions, 0);
      assert.equal(alerts.length, 1);
      assert.equal(alerts[0]!.reason, 'insufficient_balance');

      // B-5: 502 upstream failure -> strictly 0 retries (1 preflight call, 0 LLM calls)
      fakeAmr.reset();
      fakeAmr.setScenario({ scenario: 'B-5', workspaceId: ownerA.workspaceId, statusCode: 502, target: 'preflight' });
      await assert.rejects(
        () => gatedBrain.runTurn(baseTurnReq),
        (err: unknown) => isCloudError(err) && err.status === 502 && err.retryable === false,
      );
      assert.equal(fakeAmr.getState().counts.preflight, 1, '5xx must strictly do 0 retries');
      assert.equal(fakeAmr.getState().counts.completions, 0);

      // B-6: timeout -> strictly 0 retries (1 preflight call, 0 LLM calls)
      fakeAmr.reset();
      fakeAmr.setScenario({ scenario: 'B-6', workspaceId: ownerA.workspaceId, target: 'preflight', delayMs: 3_000 });
      await assert.rejects(
        () => gatedBrain.runTurn(baseTurnReq),
        (err: unknown) => isCloudError(err) && err.status === 503,
      );
      assert.equal(fakeAmr.getState().counts.preflight, 1, 'Timeout must strictly do 0 retries');
      assert.equal(fakeAmr.getState().counts.completions, 0);
      assert.equal(fakeAmr.getState().headerViolations.length, 0);
    });

    it('enforces cloud export forced redaction (4 artifact fields), PG 90-day archive TTL purge, Looper P1 single-settlement, and all 4 Looper P2 fixes', async () => {
      const paStore = createPgPersonalAgentStore(dbHandle.db);
      const owner = { workspaceId: ownerA.workspaceId, ownerId: ownerA.userId };

      // 1. Seed a message with secrets in text, link, AND all 4 artifact fields (title, url, previewUrl, downloadUrl)
      const secretToken = ['sk', 'proj', 'ExportSecretToken9876543210abcdef'].join('-');
      const secretBearer = ['om', 'pat', 'deadbeef', '1234567890abcdef1234567890abcdef'].join('_');
      const msgWithSecrets = await paStore.appendMessage(owner, {
        role: 'assistant',
        source: { kind: 'web' },
        text: `Here is your export key ${secretToken} and token ${secretBearer}`,
        links: [{ label: `Link ${secretToken}`, url: `https://example.test/?token=${secretToken}` }],
        artifacts: [
          {
            id: 'art_secret_1',
            title: `Artifact ${secretToken}`,
            kind: 'image',
            url: `https://cdn.example.test/a.png?api_key=${secretToken}`,
            previewUrl: `https://cdn.example.test/p.png?token=${secretBearer}`,
            downloadUrl: `https://cdn.example.test/d.png?secret=${secretToken}`,
          },
        ],
      });

      // Cloud runtime forces redactSecrets=true even when caller passes redactSecrets: false
      const config = buildTestConfig(env, {
        CHANNEL_CREDENTIAL_ENCRYPTION_KEY: `v1:${KEK_V1}`,
      });
      const { app, cloudTracking, unregisterShelfBridge } = createApiApp({
        config,
        db: dbHandle.db,
        checkDbHealth: dbHandle.checkHealth,
        checkStorageHealth: async () => true,
        storage: STUB_STORAGE,
        queues: {} as never,
        authStore,
        authCache: new InMemoryAuthCache(),
        eventBus,
        channelRedis: redis,
        disableWelcomeBootstrap: true,
      });

      try {
        const exportRes = await app.request('/cloud-api/personal-agent/messages/export?format=json&redactSecrets=false', {
          headers: { Authorization: `Bearer ${ownerA.pat}` },
        });
        assert.equal(exportRes.status, 200);
        const exportRaw = await exportRes.text();
        assert.equal(exportRaw.includes(secretToken), false, 'Cloud export must scrub OpenAI secret across text, links & all 4 artifact fields');
        assert.equal(exportRaw.includes(secretBearer), false, 'Cloud export must scrub PAT secret across text, links & all 4 artifact fields');

        // Also verify Looper P2-3: HTTP mutation preserves Accept-Language / locale across state rebuild
        const jaMemRes = await app.request('/cloud-api/personal-agent/memories', {
          method: 'PUT',
          headers: {
            Authorization: `Bearer ${ownerA.pat}`,
            'Content-Type': 'application/json',
            'Accept-Language': 'ja-JP,ja;q=0.9',
          },
          body: JSON.stringify({
            scope: 'user_profile',
            key: 'visual_style',
            content: 'Prefers retro pixel aesthetics',
          }),
        });
        assert.equal(jaMemRes.status, 200);
        const jaBody = (await jaMemRes.json()) as { memoryDigest: string; briefs: Array<{ title: string; badge: string }> };
        assert.match(jaBody.memoryDigest, /記憶|好み|フォーカス|学習|プロファイル/, 'HTTP mutation state snapshot must preserve Japanese locale');
      } finally {
        unregisterShelfBridge();
        await cloudTracking.shutdown({ timeoutMs: 500 });
      }

      // 2. Real PG16 90-day archive TTL purge with compaction watermark repair
      const settleHolder: { fn: ((res: ChannelSuperAgentTurnResult) => Promise<void>) | null } = { fn: null };
      const capturedSends: Array<{
        chatId: string;
        hiddenInstructions?: string;
        attachments?: Array<{ title?: string }>;
      }> = [];
      const capturedStarts: Array<{
        chatId?: string;
        hiddenInstructions?: string;
        attachments?: Array<{ title?: string }>;
      }> = [];

      const sessionsStub: PersonalAgentSessionsPort = {
        async listSessions() {
          return [{
            chatId: 'worker_chat_use_1',
            title: 'Arcade Prototype',
            latestProjectId: 'proj_arcade',
            latestProjectKind: 'game',
            state: 'idle',
            messageCount: 3,
            artifactCount: 1,
            pendingApprovalCount: 0,
            updatedAt: new Date().toISOString(),
            previewText: 'Ready to polish',
          }];
        },
        async inspectSession(_owner, chatId) {
          return {
            chatId,
            title: 'Arcade Prototype',
            latestProjectId: 'proj_arcade',
            latestProjectKind: 'game',
            state: 'idle',
            messageCount: 3,
            artifactCount: 1,
            pendingApprovalCount: 0,
            updatedAt: new Date().toISOString(),
            previewText: 'Ready to polish',
            digest: 'Arcade prototype ready for polish.',
            artifacts: [{ id: 'art_sprite_1', title: 'Sprite Sheet', kind: 'image', url: 'https://cdn.example.test/sprite.png' }],
            approvals: [],
          };
        },
        async searchSessions(ownerArg) {
          return sessionsStub.listSessions(ownerArg);
        },
        async createAndRunSession() {
          return { chatId: 'worker_chat_use_1', state: 'idle', assistantText: 'Done', artifacts: [], approvals: [] };
        },
        async sendToSession(_owner, input) {
          capturedSends.push({
            chatId: input.chatId,
            hiddenInstructions: input.hiddenInstructions,
            attachments: input.attachments?.map((a) => ({ title: a.title })),
          });
          return {
            chatId: input.chatId,
            state: 'idle',
            assistantText: 'Continuation finished with boss theme!',
            artifacts: [{ id: 'art_boss_pack_1', title: 'Boss Theme Pack', kind: 'image', url: 'https://cdn.example.test/boss-pack.png' }],
            approvals: [],
          };
        },
        async startAsyncSession(_owner, input, onSettled) {
          capturedStarts.push({
            chatId: input.chatId,
            hiddenInstructions: input.hiddenInstructions,
            attachments: input.attachments?.map((a) => ({ title: a.title })),
          });
          settleHolder.fn = onSettled;
          return { chatId: input.chatId ?? 'worker_chat_async_1', state: 'running' };
        },
        async stopSession() {},
        async answerSessionApproval() {
          return { chatId: 'worker_chat_use_1', state: 'idle', assistantText: 'Approved', artifacts: [], approvals: [] };
        },
        async renameSession() {
          return true;
        },
      };

      const oldCreatedAt = new Date(Date.now() - 120 * 24 * 60 * 60 * 1000).toISOString();
      const oldMsg = await paStore.appendMessage(owner, {
        role: 'user',
        source: { kind: 'web' },
        text: 'Ancient 120-day message to purge',
        createdAt: oldCreatedAt,
      });
      await paStore.updateProfile(owner, {
        compactedDigest: 'Old digest',
        compactedThroughMessageId: oldMsg.id,
        compactedMessageCount: 1,
        compactionCount: 1,
      });

      const purgeRuntime = createPersonalAgentRuntime({
        store: paStore,
        sessions: sessionsStub,
        publicOrigin: 'https://cloud.opendesign.test',
        cloudMode: true,
      });
      const purgeResult = await purgeRuntime.purgeExpiredArchive(owner, { retentionDays: 90 });
      assert.ok(purgeResult.purgedCount >= 1);
      assert.equal(await paStore.getMessageById(owner, oldMsg.id), null, '120-day message must be soft-deleted');
      assert.ok(await paStore.getMessageById(owner, msgWithSecrets.id), 'Recent message must survive 90-day TTL purge');
      const repairedProfile = await paStore.getProfile(owner);
      assert.notEqual(repairedProfile.compactedThroughMessageId, oldMsg.id, 'Compaction watermark must be repaired when purged');
      const audits = await paStore.listAuditLogs(owner, 20);
      assert.ok(audits.some((a) => a.action === 'archive.ttl_purge'));

      // 3. Looper P1: onSettled single-settlement guard + P2-1 auto-memory activity scrubbing + P2-4 /use continuation preserving attachments, persona & artifacts
      const owner2 = { workspaceId: ownerB.workspaceId, ownerId: ownerB.userId };
      const looperRuntime = createPersonalAgentRuntime({
        store: paStore,
        sessions: sessionsStub,
        publicOrigin: 'https://cloud.opendesign.test',
        cloudMode: true,
      });

      // Set custom persona for P2-4
      await looperRuntime.updateProfile(owner2, { persona: 'Retro synthwave game director persona.' });

      // P2-1: Auto-memory extraction scrubs secrets in activity log
      const secretMem = ['sk', 'proj', 'AutoMemorySecretLeakCheck1234567890abcd'].join('-');
      await looperRuntime.handleTurn(owner2, {
        text: `Remember that I prefer pixel art with key ${secretMem}`,
      });
      const actsAfterMem = await paStore.listActivities(owner2);
      for (const act of actsAfterMem) {
        assert.equal(JSON.stringify(act).includes(secretMem), false, 'Auto-memory activity must scrub sensitive secrets');
      }

      // P2-4: `/use` continuation preserves attachments, persona & artifacts
      const useRes = await looperRuntime.handleTurn(
        owner2,
        {
          text: '/use worker_chat_use_1 add boss music and polish sprites',
        },
        { kind: 'web' },
        {
          attachments: [
            {
              id: 'att_1',
              kind: 'image',
              title: 'boss-theme.png',
              mimeType: 'image/png',
              sizeBytes: 128,
            },
          ],
        },
      );
      assert.ok(useRes.assistantMessage);
      assert.equal(capturedSends.length, 1);
      assert.equal(capturedSends[0]!.chatId, 'worker_chat_use_1');
      assert.deepEqual(capturedSends[0]!.attachments, [{ title: 'boss-theme.png' }]);
      assert.match(capturedSends[0]!.hiddenInstructions ?? '', /Retro synthwave game director persona/);
      assert.equal(useRes.assistantMessage.artifacts?.[0]?.title, 'Boss Theme Pack');

      // P1: Async worker dispatch with concurrent duplicate onSettled callback settles strictly once
      const asyncRes = await looperRuntime.handleTurn(
        owner2,
        {
          text: 'Create a retro pixel-art space shooter playable game with 3 stages and synthwave boss battles',
        },
        { kind: 'web' },
      );
      assert.ok(asyncRes.assistantMessage);
      assert.equal(capturedStarts.length, 1);
      assert.match(capturedStarts[0]!.hiddenInstructions ?? '', /Retro synthwave game director persona/);
      assert.ok(settleHolder.fn, 'Expected async worker start with onSettled callback');
      const invokeSettled = settleHolder.fn;

      const msgCountBeforeSettle = (await paStore.listAllMessages(owner2)).length;
      const settledPayload: ChannelSuperAgentTurnResult = {
        chatId: 'worker_chat_async_1',
        state: 'idle',
        assistantText: 'Boss music and sprite polish completed!',
        artifacts: [{ id: 'art_boss_sprite_1', title: 'Polished Boss Sprite', kind: 'image', url: 'https://cdn.example.test/boss.png' }],
        approvals: [],
      };
      // Invoke onSettled TWICE concurrently -> P1 guard must produce strictly 1 settlement message with artifacts preserved
      await Promise.all([invokeSettled(settledPayload), invokeSettled(settledPayload)]);
      const allMsgsAfterSettle = await paStore.listAllMessages(owner2);
      const settlementMsgs = allMsgsAfterSettle.slice(msgCountBeforeSettle).filter((m) =>
        m.text.includes('Boss music and sprite polish completed!'),
      );
      assert.equal(settlementMsgs.length, 1, 'Looper P1: duplicate onSettled callback must settle strictly once');
      assert.equal(settlementMsgs[0]!.artifacts?.[0]?.title, 'Polished Boss Sprite');

      // P2-2: 11-locale proactive briefs & memory digest
      const all11Locales: BriefLang[] = ['en', 'zh', 'ja', 'ko', 'de', 'fr', 'ru', 'es', 'pt', 'it', 'tr'];
      const digestSet = new Set<string>();
      const briefTitleSet = new Set<string>();
      const sampleSessions = await sessionsStub.listSessions(owner2);
      const sampleMemories = [{
        id: 'm_1',
        scope: 'user_profile' as const,
        key: 'style',
        content: 'Pixel arcade style',
        origin: 'manual' as const,
        updatedAt: new Date().toISOString(),
      }];
      for (const loc of all11Locales) {
        const digest = buildMemoryDigest(sampleMemories, sampleSessions, { name: 'Odi' }, { locale: loc });
        const briefs = generateProactiveBriefs({
          sessions: sampleSessions,
          memories: sampleMemories,
          schedules: [],
          dismissedIds: [],
          feedbackMap: {},
          locale: loc,
        });
        assert.ok(digest.length > 10, `Empty digest for locale ${loc}`);
        assert.ok(briefs.length > 0, `Empty briefs for locale ${loc}`);
        digestSet.add(digest);
        briefTitleSet.add(briefs[0]!.title);
      }
      assert.equal(digestSet.size, 11, 'All 11 locales must render distinct localized memory digests');
      assert.equal(briefTitleSet.size, 11, 'All 11 locales must render distinct localized brief titles');
    });
  });
});
