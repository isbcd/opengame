import assert from 'node:assert/strict';
import { isMain } from '../shared/entry.ts';
import { isListedGameTemplate } from '../shared/game-contract.ts';
import {
  prismGameBundleManifestKey,
  unpackPrismGameArchiveToObjectStore,
  type PrismGameObjectStore,
} from '../shared/prism-game-cloud-store.ts';
import {
  allowedPublicFileOrigins,
  isGamePublicationId,
  parseFileDigest,
  parsePrismGamePublication,
  PRISM_GAME_RESOURCE_ID,
  publishedPrismGameSource,
  versionMainUrl,
  type PrismGameRawCard,
} from '../shared/prism-game-templates.ts';
import { matchesPrismPublication, optionalPrismInternalOrigin, prismCatalogUrl } from '../shared/prism-publication.ts';
import { boundedMediaBody } from '../shared/repository-media.ts';
import { runtimeEnv } from '../shared/runtime-env.ts';
import { createLogger, type Logger } from '../src/infra/logger.ts';
import { StorageService } from '../src/infra/storage.ts';
import { createStoragePrismGameObjectStore } from '../src/services/prism-game-s3-store.ts';

const DEFAULT_CONCURRENCY = 4;
const MAX_CONCURRENCY = 16;
const CATALOG_TIMEOUT_MS = 15_000;
const GAME_ID_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export interface SyncPrismGameS3Options {
  environment: 'dev' | 'prod';
  publicationId?: string;
  gameIds?: readonly string[];
  concurrency?: number;
  dryRun?: boolean;
  force?: boolean;
  fetchImpl?: typeof fetch;
}

export interface SyncPrismGameS3Deps {
  store: PrismGameObjectStore;
  logger?: Logger;
}

export interface SyncPrismGameS3Failure {
  readonly gameId: string;
  readonly message: string;
}

export interface SyncPrismGameS3Summary {
  readonly environment: 'dev' | 'prod';
  readonly publicationId: string;
  readonly dryRun: boolean;
  readonly totalGames: number;
  readonly alreadyInS3: number;
  readonly unpacked: number;
  readonly wouldUnpack: number;
  readonly skippedLegacy: number;
  readonly filesUploaded: number;
  readonly filesReused: number;
  readonly failures: readonly SyncPrismGameS3Failure[];
}

function envBoolean(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined || value.trim() === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(value.trim().toLowerCase());
}

export function parseSyncPrismGameS3Args(
  argv: readonly string[],
  defaultEnv: string | undefined = runtimeEnv.raw('prismEnv'),
): SyncPrismGameS3Options {
  let environment = (defaultEnv?.trim() || 'prod') as string;
  let publicationId: string | undefined;
  let concurrency = DEFAULT_CONCURRENCY;
  let dryRun = false;
  let force = false;
  const gameIds: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--dry-run') {
      dryRun = true;
    } else if (arg === '--force') {
      force = true;
    } else if (arg === '--env' || arg.startsWith('--env=')) {
      environment = (arg.includes('=') ? arg.slice('--env='.length) : argv[++i] ?? '').trim();
    } else if (arg === '--publication' || arg.startsWith('--publication=')) {
      publicationId = (arg.includes('=') ? arg.slice('--publication='.length) : argv[++i] ?? '').trim();
      if (!isGamePublicationId(publicationId)) {
        throw new Error(`Invalid --publication UUID: ${publicationId}`);
      }
    } else if (arg === '--concurrency' || arg.startsWith('--concurrency=')) {
      const raw = arg.includes('=') ? arg.slice('--concurrency='.length) : argv[++i];
      const parsed = Number(raw);
      if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > MAX_CONCURRENCY) {
        throw new Error(`Invalid --concurrency value (expected 1..${MAX_CONCURRENCY}): ${String(raw)}`);
      }
      concurrency = parsed;
    } else if (arg === '--game' || arg.startsWith('--game=')) {
      const raw = arg.includes('=') ? arg.slice('--game='.length) : argv[++i];
      if (!raw) throw new Error('Missing value for --game');
      for (const id of raw.split(',').map(s => s.trim()).filter(Boolean)) {
        gameIds.push(id);
      }
    } else {
      throw new Error(`Unknown CLI argument: ${arg}`);
    }
  }

  if (environment !== 'dev' && environment !== 'prod') {
    throw new Error(`Invalid --env value (expected dev|prod): ${environment}`);
  }

  return {
    environment,
    ...(publicationId ? { publicationId } : {}),
    ...(gameIds.length ? { gameIds: [...new Set(gameIds)] } : {}),
    concurrency,
    dryRun,
    force,
  };
}

function isLegacyPlayOnlyRecord(card: PrismGameRawCard, sourceSha256: string, environment: string): boolean {
  const internal = optionalPrismInternalOrigin();
  return Boolean(
    card.source &&
    !(internal && parseFileDigest(card.source, new Set([internal]))) &&
    card.url &&
    parseFileDigest(card.url, allowedPublicFileOrigins(environment)) === sourceSha256,
  );
}

/**
 * Publish-time pre-unpacker: reads a Prism game publication and unpacks every visible game archive
 * purely in memory into content-addressed S3 CAS (`catalog/blobs/<sha256>`) plus an atomic bundle
 * manifest (`catalog/game-bundles/v1/<sourceSha256>/manifest.json`). Already-unpacked archives are
 * skipped via `headObject`, making repeated runs idempotent and fast.
 */
export async function syncPrismGameTemplatesToS3(
  deps: SyncPrismGameS3Deps,
  options: SyncPrismGameS3Options,
): Promise<SyncPrismGameS3Summary> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const logger = deps.logger;
  const channel = new URL('.', prismCatalogUrl(options.environment, PRISM_GAME_RESOURCE_ID));

  let versionUrl: URL;
  let expectedPublicationId: string;
  if (options.publicationId) {
    expectedPublicationId = options.publicationId;
    versionUrl = versionMainUrl(channel, `versions/${options.publicationId}/main.json`);
  } else {
    const manifestRes = await fetchImpl(new URL('manifest.json', channel).href, {
      redirect: 'error',
      signal: AbortSignal.timeout(CATALOG_TIMEOUT_MS),
    });
    const manifest = JSON.parse((await boundedMediaBody(manifestRes, 128 * 1024)).toString('utf8'));
    assert(
      matchesPrismPublication(manifest, options.environment, PRISM_GAME_RESOURCE_ID)
        && isGamePublicationId(manifest.publicationId),
      'Invalid game manifest',
    );
    expectedPublicationId = manifest.publicationId;
    versionUrl = versionMainUrl(channel, manifest.mainUrl);
  }

  const mainRes = await fetchImpl(versionUrl.href, {
    redirect: 'error',
    signal: AbortSignal.timeout(CATALOG_TIMEOUT_MS),
  });
  const parsed = parsePrismGamePublication(await boundedMediaBody(mainRes, 16 * 1024 * 1024), options.environment);
  assert.equal(parsed.pub.publicationId, expectedPublicationId, 'Publication ID mismatch');

  const translations = new Map<string, Map<string, PrismGameRawCard>>();
  for (const [language, page] of Object.entries(parsed.pub.content)) {
    for (const card of page.games) {
      if (typeof card?.id !== 'string' || !GAME_ID_RE.test(card.id)) continue;
      const rows = translations.get(card.id) ?? new Map<string, PrismGameRawCard>();
      rows.set(language, card);
      translations.set(card.id, rows);
    }
  }

  const filter = options.gameIds ? new Set(options.gameIds) : null;
  const targets: Array<{ id: string; card: PrismGameRawCard; rows: Map<string, PrismGameRawCard> }> = [];
  for (const [id, rows] of translations) {
    if (filter && !filter.has(id)) continue;
    const card = rows.get(parsed.locale);
    if (!card || card.isVisible === false || !isListedGameTemplate(id)) continue;
    targets.push({ id, card, rows });
  }

  let alreadyInS3 = 0;
  let unpacked = 0;
  let wouldUnpack = 0;
  let skippedLegacy = 0;
  let filesUploaded = 0;
  let filesReused = 0;
  const failures: SyncPrismGameS3Failure[] = [];

  const concurrency = options.concurrency ?? DEFAULT_CONCURRENCY;
  let cursor = 0;
  const limit = Math.max(1, Math.min(concurrency, targets.length || 1));

  await Promise.all(
    Array.from({ length: limit }, async () => {
      while (cursor < targets.length) {
        const target = targets[cursor++];
        try {
          const { hash: sourceSha256, archiveUrl } = publishedPrismGameSource(target.rows, options.environment);
          if (isLegacyPlayOnlyRecord(target.card, sourceSha256, options.environment)) {
            skippedLegacy += 1;
            continue;
          }

          const manifestKey = prismGameBundleManifestKey(sourceSha256);
          if (!options.force) {
            const existing = await deps.store.headObject(manifestKey);
            if (existing && existing.contentLength > 0) {
              alreadyInS3 += 1;
              continue;
            }
          }

          if (options.dryRun) {
            wouldUnpack += 1;
            logger?.info('Would unpack Prism game bundle to S3', {
              gameId: target.id,
              sourceSha256,
              manifestKey,
            });
            continue;
          }

          const result = await unpackPrismGameArchiveToObjectStore({
            store: deps.store,
            gameId: target.id,
            sourceSha256,
            archiveUrl,
            force: options.force,
            fetchImpl,
          });
          if (result.alreadyPresent) {
            alreadyInS3 += 1;
          } else {
            unpacked += 1;
            filesUploaded += result.filesUploaded;
            filesReused += result.filesReused;
            logger?.info('Unpacked Prism game bundle to S3', {
              gameId: target.id,
              sourceSha256,
              filesUploaded: result.filesUploaded,
              filesReused: result.filesReused,
            });
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          failures.push({ gameId: target.id, message });
          logger?.warn('Failed to sync Prism game bundle to S3', { gameId: target.id, error: message });
        }
      }
    }),
  );

  return {
    environment: options.environment,
    publicationId: parsed.pub.publicationId,
    dryRun: Boolean(options.dryRun),
    totalGames: targets.length,
    alreadyInS3,
    unpacked,
    wouldUnpack,
    skippedLegacy,
    filesUploaded,
    filesReused,
    failures,
  };
}

async function main(): Promise<void> {
  const options = parseSyncPrismGameS3Args(process.argv.slice(2));
  const bucket = process.env.S3_BUCKET?.trim();
  const region = process.env.S3_REGION?.trim() || 'us-east-1';
  if (!bucket) {
    throw new Error('S3_BUCKET environment variable is required');
  }
  const rawLogLevel = process.env.LOG_LEVEL?.trim();
  const level =
    rawLogLevel === 'debug' || rawLogLevel === 'info' || rawLogLevel === 'warn' || rawLogLevel === 'error'
      ? rawLogLevel
      : 'info';
  const logger = createLogger({
    level,
    bindings: { service: 'games-sync-s3' },
  });
  const storage = new StorageService({
    bucket,
    region,
    endpoint: process.env.S3_ENDPOINT?.trim() || undefined,
    publicEndpoint: process.env.S3_PUBLIC_ENDPOINT?.trim() || undefined,
    accessKeyId: process.env.S3_ACCESS_KEY_ID?.trim() || undefined,
    secretAccessKey: process.env.S3_SECRET_ACCESS_KEY?.trim() || undefined,
    forcePathStyle: envBoolean(process.env.S3_FORCE_PATH_STYLE, Boolean(process.env.S3_ENDPOINT?.trim())),
  });
  const store = createStoragePrismGameObjectStore(storage);
  const summary = await syncPrismGameTemplatesToS3({ store, logger }, options);
  console.log(JSON.stringify(summary, null, 2));
  if (summary.failures.length > 0) {
    process.exitCode = 1;
  }
}

if (isMain(import.meta.url)) {
  main().catch(error => {
    console.error(error instanceof Error ? error.stack ?? error.message : String(error));
    process.exitCode = 1;
  });
}
