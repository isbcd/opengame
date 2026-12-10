/**
 * OpenGame Local full-stack BFF mount for `@opendesignai/media-sdk/server`.
 *
 * Mounts the standard 7-route SDK protocol at `/motion-api/media-sdk` (and `/design-api/media-sdk`):
 *   - GET  /motion-api/media-sdk/models
 *   - GET  /motion-api/media-sdk/voices
 *   - POST /motion-api/media-sdk/estimate
 *   - POST /motion-api/media-sdk/uploads
 *   - POST /motion-api/media-sdk/tasks
 *   - GET  /motion-api/media-sdk/tasks/:modality/:taskId
 *   - GET  /motion-api/media-sdk/tasks/:modality/:taskId/content
 *
 * Wired directly to OpenGame's real signed-in account / Cloud credentials (`gatewayFor(store)`)
 * and real `AssetLibrary` (via `onTaskSucceeded`), behind `server.ts`'s existing loopback and
 * same-origin mutation guards.
 */

import { randomUUID } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { createMediaServerHandler, type MediaFrontendTaskSnapshot } from '../packages/media-sdk/src/server/index.ts';
import { createNodeHttpFetch, downloadToFile, toNodeMediaHandler } from '../packages/media-sdk/src/node/index.ts';
import { assetMediaUrl } from '../shared/asset-library.ts';
import type { WorkspaceStore } from '../workspace.ts';
import { AssetLibrary } from './asset-library.ts';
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

function sanitizeRequestIdToken(raw: string): string {
  const cleaned = raw.replace(/[^A-Za-z0-9_-]/g, '_').replace(/_+/g, '_').slice(0, 72);
  return cleaned || 'task';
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
): Promise<OpenGameMediaSdkDeliveryResult> {
  if (snapshot.modality === 'world') {
    // World scenes return interactive multi-artifact bundles (splat/panorama/mesh) served directly via contentUrl.
    return { assets: [] };
  }
  const library = new AssetLibrary(store);
  const stagingDir = await store.safePath('uploads', library.root);
  await mkdir(stagingDir, { recursive: true, mode: 0o700 });
  const assets: OpenGameMediaSdkDeliveredAsset[] = [];

  type DownloadableItem = {
    readonly index: number;
    readonly url?: string;
    readonly b64Json?: string;
    readonly mimeType?: string;
    readonly authenticated?: boolean;
  };
  const items: DownloadableItem[] = [];
  const mediaApiBase = client.config.mediaApiBase;

  if (snapshot.modality === 'image') {
    const task = await client.images.getTask(snapshot.taskId, { auth });
    task.assets.forEach((entry, index) => {
      if (entry.url) {
        items.push({ index, url: entry.url, mimeType: entry.mime_type, authenticated: entry.url.startsWith(`${mediaApiBase}/`) });
      } else if (entry.asset_id) {
        items.push({ index, url: `${mediaApiBase}/assets/${encodeURIComponent(entry.asset_id)}/content`, mimeType: entry.mime_type, authenticated: true });
      }
    });
  } else if (snapshot.modality === 'audio') {
    const task = await client.audio.getTask(snapshot.taskId, { auth });
    task.assets.forEach((entry, index) => {
      if (entry.url) {
        items.push({ index, url: entry.url, mimeType: entry.mime_type, authenticated: entry.url.startsWith(`${mediaApiBase}/`) });
      } else if (entry.asset_id) {
        items.push({ index, url: `${mediaApiBase}/assets/${encodeURIComponent(entry.asset_id)}/content`, mimeType: entry.mime_type, authenticated: true });
      }
    });
  } else if (snapshot.modality === 'video') {
    items.push({
      index: 0,
      url: `${mediaApiBase}/videos/tasks/${encodeURIComponent(snapshot.taskId)}/content`,
      mimeType: snapshot.outputs[0]?.mimeType ?? 'video/mp4',
      authenticated: true,
    });
  } else if (snapshot.modality === '3d') {
    const primary = snapshot.outputs.find(o => o.artifactKey === 'model' || o.mimeType?.includes('gltf')) ?? snapshot.outputs[0];
    if (primary?.artifactKey) {
      items.push({
        index: 0,
        url: `${mediaApiBase}/3d/tasks/${encodeURIComponent(snapshot.taskId)}/artifacts/${encodeURIComponent(primary.artifactKey)}`,
        mimeType: primary.mimeType ?? 'model/gltf-binary',
        authenticated: true,
      });
    }
  }

  for (const item of items) {
    const ext = defaultExtensionForOutput(snapshot.modality, item.mimeType);
    const tempFile = path.join(stagingDir, `sdk-${randomUUID()}.${ext}`);
    try {
      if (item.b64Json) {
        await writeFile(tempFile, Buffer.from(item.b64Json, 'base64'), { mode: 0o600 });
      } else if (item.url) {
        await downloadToFile(client, item.url, tempFile, {
          auth: item.authenticated ? auth : undefined,
          authenticated: item.authenticated === true,
        });
      } else {
        continue;
      }
      const requestId = `sdk_${snapshot.modality}_${sanitizeRequestIdToken(snapshot.taskId)}_${item.index}`.slice(0, 100);
      const name = `${snapshot.model || snapshot.modality} (${snapshot.taskId.slice(0, 8)}).${ext}`;
      const imported = await library.importFile(tempFile, {
        requestId,
        name,
        expectedModality: snapshot.modality === '3d' ? '3d' : snapshot.modality,
      });
      assets.push({
        assetId: imported.id,
        versionId: imported.currentVersionId,
        mediaUrl: assetMediaUrl(imported.id, imported.currentVersionId),
        modality: imported.modality,
        index: item.index,
      });
    } finally {
      await rm(tempFile, { force: true }).catch(() => {});
    }
  }
  return { assets };
}

type CachedHandlerEntry = {
  readonly baseUrl: string;
  readonly nodeHandler: (req: IncomingMessage, res: ServerResponse) => Promise<void>;
};

const handlerCache = new WeakMap<WorkspaceStore, Map<string, CachedHandlerEntry>>();

export function createOpenGameMediaSdkNodeHandler(
  store: WorkspaceStore,
  options: OpenGameMediaSdkServerOptions = {},
): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  const basePath = options.basePath ?? '/motion-api/media-sdk';
  const resolveAccess = options.resolveAccess ?? (() => gatewayFor(store).resolveOpenDesignAccess());
  const deliveredCache = new Map<string, OpenGameMediaSdkDeliveryResult>();
  const inflightDelivery = new Map<string, Promise<OpenGameMediaSdkDeliveryResult>>();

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
    onTaskSucceeded: async (ctx, snapshot) => {
      const key = `${snapshot.modality}:${snapshot.taskId}`;
      const cached = deliveredCache.get(key);
      if (cached) return cached;
      let pending = inflightDelivery.get(key);
      if (!pending) {
        const authToken = typeof ctx.auth === 'string' ? ctx.auth : '';
        pending = deliverSnapshotToAssetLibrary(store, client, authToken, snapshot)
          .then(result => {
            deliveredCache.set(key, result);
            return result;
          })
          .finally(() => {
            inflightDelivery.delete(key);
          });
        inflightDelivery.set(key, pending);
      }
      return pending;
    },
  });

  return toNodeMediaHandler(webHandler);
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
  const prefixMatch = /^(\/(?:motion|design)-api\/media-sdk)(?:\/|$)/.exec(originalPathname);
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
    entry = {
      baseUrl,
      nodeHandler: createOpenGameMediaSdkNodeHandler(store, { basePath, client }),
    };
    byPrefix.set(basePath, entry);
  }
  await entry.nodeHandler(req, res);
  return true;
}
