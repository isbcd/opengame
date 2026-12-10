/**
 * OpenGame Local full-stack BFF mount for `@opendesignai/media-sdk/server`.
 *
 * Mounts the standard 9-route SDK protocol at `/motion-api/media-sdk` (plus `/design-api/media-sdk` and `/cloud-api/media-sdk`):
 *   - GET  /motion-api/media-sdk/models
 *   - GET  /motion-api/media-sdk/voices
 *   - POST /motion-api/media-sdk/estimate
 *   - POST /motion-api/media-sdk/uploads
 *   - POST /motion-api/media-sdk/tasks
 *   - GET  /motion-api/media-sdk/tasks/:modality/:taskId
 *   - GET  /motion-api/media-sdk/tasks/:modality/:taskId/content
 *
 * Wired directly to OpenGame's real signed-in account / Cloud credentials (`gatewayFor(store)`)
 * and real `AssetLibrary` (via `onTaskSucceeded` + SDK-provided `helpers.sources` with zero extra
 * `getTask` RTT, tagged as `source: 'generated'` with exact model & prompt parity).
 */

import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import {
  createMediaServerHandler,
  type MediaFrontendSubmitRequest,
  type MediaFrontendTaskSnapshot,
  type MediaServerTaskSuccessHelpers,
} from '../packages/media-sdk/src/server/index.ts';
import { createNodeHttpFetch, downloadToFile, toNodeMediaHandler } from '../packages/media-sdk/src/node/index.ts';
import { assetMediaUrl } from '../shared/asset-library.ts';
import type { WorkspaceStore } from '../workspace.ts';
import { assetHash, AssetLibrary, atomicAssetJson } from './asset-library.ts';
import { createOpenGameMediaSdkClient, OFFICIAL_AMR_ORIGIN, type MediaClient } from './media-sdk-bridge.ts';
import { gatewayFor } from './service.ts';

export type OpenGameMediaSdkDeliveredAsset = {
  readonly assetId: string;
  readonly versionId: string;
  readonly mediaUrl: string;
  readonly modality: string;
  readonly index: number;
};

export type OpenGameMediaSdkDeliveryResult = {
  readonly assets: readonly OpenGameMediaSdkDeliveredAsset[];
};

export type OpenGameMediaSdkServerOptions = {
  readonly basePath?: string;
  readonly client?: MediaClient;
  readonly resolveAccess?: () => Promise<{ readonly baseUrl: string; readonly key: string } | undefined>;
  readonly livePublicCatalog?: boolean;
};

type SubmittedTaskMeta = {
  readonly model: string;
  readonly prompt?: string;
  readonly parameters?: Record<string, unknown>;
};

function sanitizeRequestIdToken(raw: string): string {
  const cleaned = raw.replace(/[^A-Za-z0-9_-]/g, '_').replace(/_+/g, '_').slice(0, 72);
  return cleaned || 'task';
}

function deriveGeneratedAssetName(snapshot: MediaFrontendTaskSnapshot, meta?: SubmittedTaskMeta): string {
  const prompt = meta?.prompt?.trim().replace(/\s+/g, ' ');
  if (prompt) {
    return prompt.length > 72 ? `${prompt.slice(0, 71).trimEnd()}…` : prompt;
  }
  return `${snapshot.model || snapshot.modality} (${snapshot.taskId.slice(0, 8)})`;
}

function defaultExtensionForOutput(modality: string, mimeType?: string): string {
  const lower = (mimeType ?? '').toLowerCase();
  if (lower.includes('png')) return 'png';
  if (lower.includes('webp')) return 'webp';
  if (lower.includes('jpeg') || lower.includes('jpg')) return 'jpg';
  if (lower.includes('mp4')) return 'mp4';
  if (lower.includes('mpeg') || lower.includes('mp3')) return 'mp3';
  if (lower.includes('wav')) return 'wav';
  if (lower.includes('gltf-binary') || lower.includes('glb')) return 'glb';
  if (modality === 'video') return 'mp4';
  if (modality === 'audio') return 'mp3';
  if (modality === '3d') return 'glb';
  return 'png';
}

async function deliverSnapshotToAssetLibrary(
  store: WorkspaceStore,
  client: MediaClient,
  auth: string,
  snapshot: MediaFrontendTaskSnapshot,
  helpers: MediaServerTaskSuccessHelpers,
  meta?: SubmittedTaskMeta,
): Promise<OpenGameMediaSdkDeliveryResult> {
  if (snapshot.modality === 'world') {
    // World scenes return interactive multi-artifact bundles (splat/panorama/mesh) served directly via contentUrl.
    return { assets: [] };
  }

  // For 3D tasks, persist the primary GLB model artifact into OpenGame's AssetLibrary.
  const sources = snapshot.modality === '3d'
    ? (() => {
        const primary = helpers.sources.find(s => s.output.artifactKey === 'model' || s.output.mimeType?.includes('gltf'))
          ?? helpers.sources[0];
        return primary ? [primary] : [];
      })()
    : helpers.sources;

  const library = new AssetLibrary(store);
  const stagingDir = await library.store.safePath('uploads', library.root);
  await mkdir(stagingDir, { recursive: true, mode: 0o700 });
  const assets: OpenGameMediaSdkDeliveredAsset[] = [];

  for (const source of sources) {
    const ext = defaultExtensionForOutput(snapshot.modality, source.output.mimeType);
    const tempFile = path.join(stagingDir, `sdk-${randomUUID()}.${ext}`);
    try {
      await downloadToFile(client, source.url, tempFile, {
        auth: source.authenticated ? auth : undefined,
        authenticated: source.authenticated,
      });

      const requestId = `sdk_${snapshot.modality}_${sanitizeRequestIdToken(snapshot.taskId)}_${source.output.index}`.slice(0, 100);
      const name = deriveGeneratedAssetName(snapshot, meta);
      const modelTag = snapshot.model.includes(':') ? snapshot.model : `account:${snapshot.model || meta?.model || snapshot.modality}`;
      const expectedModality = snapshot.modality === '3d' ? '3d' : snapshot.modality;

      const prepared = await library.prepare(tempFile);
      const requestHash = assetHash({ sha256: prepared.sha256, requestId, modelTag });
      try {
        const saved = await library.store.lock(async () => {
          const receiptPath = await library.store.safePath(`requests/${assetHash(requestId)}.json`, library.root);
          const previous = await readFile(receiptPath, 'utf8').then(
            value => JSON.parse(value) as { requestHash: string; assetId: string },
            (error: NodeJS.ErrnoException) => {
              if (error.code !== 'ENOENT') throw error;
              return undefined;
            },
          );
          if (previous) {
            try {
              const existing = await library.get(previous.assetId);
              if (existing.versions.some(v => v.requestId === requestId)) return existing;
            } catch (error) {
              if ((error as Error).message !== 'ASSET_NOT_FOUND') throw error;
            }
          }
          const createId = previous?.assetId ?? randomUUID();
          await atomicAssetJson(receiptPath, { requestHash, assetId: createId });
          return library.addLocked(prepared, {
            createId,
            name,
            expectedModality,
            version: {
              source: 'generated',
              model: modelTag,
              ...(meta?.prompt ? { prompt: meta.prompt } : {}),
              ...(meta?.parameters && Object.keys(meta.parameters).length > 0 ? { parameters: meta.parameters } : {}),
              references: [],
              requestId,
              requestHash,
            },
          });
        });
        assets.push({
          assetId: saved.id,
          versionId: saved.currentVersionId,
          mediaUrl: assetMediaUrl(saved.id, saved.currentVersionId),
          modality: saved.modality,
          index: source.output.index,
        });
      } finally {
        await rm(prepared.file, { force: true }).catch(() => {});
      }
    } finally {
      await rm(tempFile, { force: true }).catch(() => {});
    }
  }
  return { assets };
}

type CachedHandlerEntry = {
  readonly baseUrl: string;
  readonly nodeHandler: (req: IncomingMessage, res: ServerResponse) => Promise<void>;
  readonly close: () => void;
};

const handlerCache = new WeakMap<WorkspaceStore, Map<string, CachedHandlerEntry>>();

export function createOpenGameMediaSdkNodeHandler(
  store: WorkspaceStore,
  options: OpenGameMediaSdkServerOptions & { readonly backgroundDelivery?: boolean } = {},
): ((req: IncomingMessage, res: ServerResponse) => Promise<void>) & { close(): void } {
  const basePath = options.basePath ?? '/motion-api/media-sdk';
  const resolveAccess = options.resolveAccess ?? (() => gatewayFor(store).resolveOpenDesignAccess());
  const submittedMeta = new Map<string, SubmittedTaskMeta>();

  const client = options.client ?? createOpenGameMediaSdkClient({
    baseUrl: OFFICIAL_AMR_ORIGIN,
    auth: async () => {
      const access = await resolveAccess();
      if (!access?.key) {
        throw Object.assign(new Error('Sign in with OpenDesign to use multimodal models'), {
          status: 401,
          code: 'unauthorized',
        });
      }
      return access.key;
    },
    fetcher: createNodeHttpFetch(),
  });

  const webHandler = createMediaServerHandler({
    client,
    basePath,
    livePublicCatalog: options.livePublicCatalog ?? true,
    backgroundDelivery: options.backgroundDelivery ?? false,
    resolveRequestContext: async () => {
      const access = await resolveAccess();
      if (!access?.key) {
        throw Object.assign(new Error('Sign in with OpenDesign to use multimodal models'), {
          status: 401,
          code: 'unauthorized',
        });
      }
      return {
        auth: access.key,
        scopeKey: 'opengame-local',
      };
    },
    onTaskSubmitted: (_ctx, snapshot, payload: MediaFrontendSubmitRequest) => {
      const key = `${snapshot.modality}:${snapshot.taskId}`;
      if (submittedMeta.size >= 512) {
        const oldest = submittedMeta.keys().next().value;
        if (oldest) submittedMeta.delete(oldest);
      }
      submittedMeta.set(key, {
        model: payload.model,
        ...(typeof payload.prompt === 'string' && payload.prompt.trim() ? { prompt: payload.prompt.trim() } : {}),
        ...(payload.parameters ? { parameters: { ...payload.parameters } } : {}),
      });
    },
    // Single-flight deduplication and bounded delivery caching are enforced natively by `@opendesignai/media-sdk/server`.
    onTaskSucceeded: async (ctx, snapshot, _request, helpers) => {
      const key = `${snapshot.modality}:${snapshot.taskId}`;
      const authToken = typeof ctx.auth === 'string' ? ctx.auth : '';
      return deliverSnapshotToAssetLibrary(store, client, authToken, snapshot, helpers, submittedMeta.get(key));
    },
  });

  const nodeHandler = toNodeMediaHandler(webHandler);
  return Object.assign(nodeHandler, {
    close(): void {
      webHandler.close();
      submittedMeta.clear();
    },
  });
}

/** Abort any active background delivery watchers and release caches for a workspace store on server shutdown. */
export function closeMediaSdkHandlers(store: WorkspaceStore): void {
  const byPrefix = handlerCache.get(store);
  if (!byPrefix) return;
  for (const entry of byPrefix.values()) {
    entry.close();
  }
  byPrefix.clear();
  handlerCache.delete(store);
}

/**
 * HTTP route dispatcher called by `server.ts` for `/motion-api/media-sdk/*` and `/design-api/media-sdk/*`.
 * Reuses one cached handler per workspace store + mount prefix while resolving credentials fresh per request.
 */
export async function mediaSdkHttp(
  req: IncomingMessage,
  res: ServerResponse,
  originalPathname: string,
  store: WorkspaceStore,
): Promise<boolean> {
  const prefixMatch = /^(\/(?:motion|design|cloud)-api\/media-sdk)(?:\/|$)/.exec(originalPathname);
  if (!prefixMatch) return false;
  const basePath = prefixMatch[1]!;

  const access = await gatewayFor(store).resolveOpenDesignAccess();
  const baseUrl = access?.baseUrl ?? OFFICIAL_AMR_ORIGIN;

  let byPrefix = handlerCache.get(store);
  if (!byPrefix) {
    byPrefix = new Map();
    handlerCache.set(store, byPrefix);
  }
  let entry = byPrefix.get(basePath);
  if (!entry || entry.baseUrl !== baseUrl) {
    entry?.close();
    const client = createOpenGameMediaSdkClient({
      baseUrl,
      auth: async () => {
        const current = await gatewayFor(store).resolveOpenDesignAccess();
        if (!current?.key) {
          throw Object.assign(new Error('Sign in with OpenDesign to use multimodal models'), {
            status: 401,
            code: 'unauthorized',
          });
        }
        return current.key;
      },
      fetcher: createNodeHttpFetch(),
    });
    const created = createOpenGameMediaSdkNodeHandler(store, {
      basePath,
      client,
      backgroundDelivery: true,
    });
    entry = {
      baseUrl,
      nodeHandler: created,
      close: () => created.close(),
    };
    byPrefix.set(basePath, entry);
  }
  await entry.nodeHandler(req, res);
  return true;
}
