import type { Hono, MiddlewareHandler } from 'hono';
import type { Redis } from 'ioredis';
import type { AuthEnv } from '../auth/middleware.ts';
import type { AuthStore } from '../auth/store.ts';
import {
  createCloudChannelAdapters,
  type CloudChannelBridgePort,
  type CloudPublicationPort,
  type CloudPublishApprovalPort,
} from '../channels/cloud-adapters.ts';
import { ChannelCredentialCipher, type ChannelCipherConfig } from '../channels/crypto.ts';
import { createChannelRouter } from '../channels/router.ts';
import { createChannelRoutes } from '../channels/routes.ts';
import { createChannelService, type ChannelService } from '../channels/service.ts';
import { createPgChannelStore } from '../channels/stores/pg-store.ts';
import {
  createLocalChannelCoordinator,
  createRedisChannelCoordinator,
  type ChannelEventBusLike,
  type ChannelRedisLike,
} from '../channels/stores/redis-coord.ts';
import {
  createInMemoryCloudTurnJobPort,
  createRedisCloudTurnJobPort,
  type CloudTurnJobPort,
} from '../channels/turn-job-port.ts';
import type { ChannelCoordinatorPort, ChannelStorePort } from '../channels/types.ts';
import type { AuthContext } from '../contracts/auth.ts';
import type { Database } from '../db/client.ts';
import type { RateLimiter } from '../infra/redis.ts';
import { createAmrGatedBrainPort } from '../personal-agent/amr-billing.ts';
import { createHttpLlmBrainPort } from '../personal-agent/llm-client.ts';
import { createPgPersonalAgentStore } from '../personal-agent/pg-store.ts';
import { createPersonalAgentRoutes } from '../personal-agent/routes.ts';
import { createPersonalAgentRuntime, type PersonalAgentRuntime } from '../personal-agent/runtime.ts';
import type { PersonalAgentBrainPort, PersonalAgentStorePort } from '../personal-agent/types.ts';
import type { AssetLibraryService } from '../services/asset-library-service.ts';

export type { CloudChannelBridgePort };

export interface ChannelsOdiApiDeps {
  /** Optional Redis client used by the cloud Channels coordinator and durable turn-job port. */
  readonly channelRedis?: Redis;
  readonly channelStore?: ChannelStorePort;
  readonly channelCoordinator?: ChannelCoordinatorPort;
  readonly channelTurnJobPort?: CloudTurnJobPort;
  readonly channelFetch?: typeof fetch;
  readonly personalAgentStore?: PersonalAgentStorePort;
  readonly personalAgentBrain?: PersonalAgentBrainPort;
}

export interface ChannelsOdiApiServices {
  readonly channelService: ChannelService;
  readonly channelCoordinator: ChannelCoordinatorPort;
  readonly channelTurnJobPort: CloudTurnJobPort;
  readonly personalAgentRuntime: PersonalAgentRuntime;
}

export type ChannelsReadinessStatus = {
  status: 'ready' | 'degraded';
  encryption: 'ready' | 'unconfigured';
  coordinator: 'redis' | 'local';
  gateway: 'worker_managed';
};

export type CreateChannelsAndOdiWiringInput = {
  deps: ChannelsOdiApiDeps;
  config: ChannelCipherConfig & {
    AUTH_MODE: AuthContext['authMode'];
    AMR_API_INTERNAL_URL?: string;
    PREVIEW_PUBLIC_ORIGIN?: string | null;
  };
  internalServiceToken?: string;
  db: Database;
  eventBus: unknown;
  defaultFetch: typeof fetch;
  cloudBridgeEnabled: boolean;
  loadBridge: () => Promise<CloudChannelBridgePort>;
  authStore: Pick<AuthStore, 'findMembership'>;
  assets: Pick<AssetLibraryService, 'openAssetVersionFile'>;
  publishApprovals: CloudPublishApprovalPort;
  appOrigin: string;
  publication?: CloudPublicationPort;
  designPublication?: CloudPublicationPort;
  motionPublication?: CloudPublicationPort;
  logger: {
    info: (msg: string, meta?: Record<string, unknown>) => void;
    warn: (msg: string, meta?: Record<string, unknown>) => void;
    error: (msg: string, meta?: Record<string, unknown>) => void;
  };
};

export function createChannelsAndOdiWiring(input: CreateChannelsAndOdiWiringInput): {
  services: ChannelsOdiApiServices;
  getReadiness: (redisHealthy: boolean) => ChannelsReadinessStatus;
  mountRoutes: (
    app: Hono<AuthEnv>,
    authWithWelcome: MiddlewareHandler<AuthEnv>,
    rateLimiter?: RateLimiter,
  ) => void;
} {
  const { deps, config, db, logger } = input;
  const channelFetch = deps.channelFetch ?? input.defaultFetch;
  const channelCipher = new ChannelCredentialCipher(config);
  const channelStore = deps.channelStore ?? createPgChannelStore(db, channelCipher);
  const channelEventBus = (
    typeof (input.eventBus as Partial<ChannelEventBusLike> | undefined)?.publish === 'function'
    && typeof (input.eventBus as Partial<ChannelEventBusLike> | undefined)?.subscribe === 'function'
  )
    ? (input.eventBus as ChannelEventBusLike)
    : undefined;
  const channelCoordinatorMode: 'redis' | 'local' = deps.channelCoordinator
    ? (deps.channelRedis ? 'redis' : 'local')
    : (deps.channelRedis && channelEventBus ? 'redis' : 'local');
  const channelCoordinator = deps.channelCoordinator ?? (
    deps.channelRedis && channelEventBus
      ? createRedisChannelCoordinator(deps.channelRedis as unknown as ChannelRedisLike, channelEventBus)
      : createLocalChannelCoordinator()
  );
  const channelTurnJobPort = deps.channelTurnJobPort ?? (
    deps.channelRedis
      ? createRedisCloudTurnJobPort(deps.channelRedis)
      : createInMemoryCloudTurnJobPort()
  );

  const cloudChannelAdapters = createCloudChannelAdapters({
    cloudBridgeEnabled: input.cloudBridgeEnabled,
    loadBridge: input.loadBridge,
    resolveChannelSession: () => undefined,
    resolveTrackingActor: async () => undefined,
    authStore: input.authStore,
    authMode: config.AUTH_MODE,
    assets: input.assets,
    publishApprovals: input.publishApprovals,
    appOrigin: input.appOrigin,
    publication: input.publication,
    designPublication: input.designPublication,
    motionPublication: input.motionPublication,
  });

  const personalAgentStore = deps.personalAgentStore ?? createPgPersonalAgentStore(db);
  const amrInternalToken = input.internalServiceToken || '';
  const gatewayPath = ['', 'api', 'v1', 'model-gateway', 'v1'].join('/');
  const personalAgentBrain: PersonalAgentBrainPort | undefined = deps.personalAgentBrain ?? (
    config.AMR_API_INTERNAL_URL && amrInternalToken
      ? createAmrGatedBrainPort({
          inner: createHttpLlmBrainPort(
            () => ({
              provider: 'amr-gateway',
              protocol: 'openai',
              baseUrl: `${config.AMR_API_INTERNAL_URL!.replace(/\/+$/, '')}${gatewayPath}`,
              apiKey: amrInternalToken,
              model: 'gpt-4o-mini',
              authMode: 'internal-token',
            }),
            channelFetch,
            { cloudMode: true },
          ),
          amrBaseUrl: config.AMR_API_INTERNAL_URL,
          internalToken: amrInternalToken,
          fetchImpl: channelFetch,
          onPreflightBlocked: (ev) => {
            logger.warn('Odi AMR billing preflight blocked', {
              workspaceId: ev.workspaceId,
              ownerId: ev.ownerId,
              requestId: ev.requestId,
              status: ev.status,
              code: ev.code,
              reason: ev.reason,
            });
          },
        })
      : undefined
  );

  const personalAgentRuntime = createPersonalAgentRuntime({
    store: personalAgentStore,
    sessions: cloudChannelAdapters.personalAgentSessions,
    deploy: cloudChannelAdapters.channelDeploy,
    publicOrigin: input.appOrigin,
    brain: personalAgentBrain,
    cloudMode: true,
    schedulerSupported: false,
  });

  const channelRouter = createChannelRouter({
    store: channelStore,
    coordinator: channelCoordinator,
    runner: cloudChannelAdapters.channelRunner,
    deploy: cloudChannelAdapters.channelDeploy,
    personalAgent: personalAgentRuntime.channelPort,
    publicOrigin: input.appOrigin,
    previewOrigin: config.PREVIEW_PUBLIC_ORIGIN ?? undefined,
    fetchImpl: channelFetch,
    logger: {
      info: (msg, meta) => logger.info(msg, meta),
      warn: (msg, meta) => logger.warn(msg, meta),
      error: (msg, meta) => logger.error(msg, meta),
    },
  });

  // Persistent WS gateways run exclusively in standalone `worker-channels` replicas.
  const channelService = createChannelService({
    store: channelStore,
    coordinator: channelCoordinator,
    router: channelRouter,
    publicOrigin: input.appOrigin,
    fetchImpl: channelFetch,
    cloudMode: true,
    assertEncryptionReady: () => {
      channelCipher.getActiveKeyVersion();
    },
  });

  return {
    services: {
      channelService,
      channelCoordinator,
      channelTurnJobPort,
      personalAgentRuntime,
    },
    getReadiness: (redisHealthy: boolean): ChannelsReadinessStatus => {
      const encryptionReady = channelCipher.hasActiveKey();
      return {
        status: encryptionReady && (channelCoordinatorMode === 'local' || redisHealthy) ? 'ready' : 'degraded',
        encryption: encryptionReady ? 'ready' : 'unconfigured',
        coordinator: channelCoordinatorMode,
        gateway: 'worker_managed',
      };
    },
    mountRoutes: (app, authWithWelcome, rateLimiter) => {
      const channelsRouter = createChannelRoutes({ service: channelService, auth: authWithWelcome });
      app.route('/motion-api/channels', channelsRouter);
      app.route('/cloud-api/channels', channelsRouter);
      const personalAgentRouter = createPersonalAgentRoutes({
        runtime: personalAgentRuntime,
        auth: authWithWelcome,
        rateLimiter,
        forceRedactSecrets: true,
      });
      app.route('/motion-api/personal-agent', personalAgentRouter);
      app.route('/cloud-api/personal-agent', personalAgentRouter);
    },
  };
}
