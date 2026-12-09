#!/usr/bin/env node
/**
 * Sync AMR multimodal capabilities & parameter schemas into the frozen SDK snapshot
 * (`src/capabilities/snapshot.generated.ts`).
 *
 * Sources (in priority order):
 *   1. Live public AMR catalog (`GET <origin>/api/v1/public/media/catalog` — zero auth!)
 *   2. Optional AMR repo `data/json/models.json` (`--amr-repo <path>` or `--amr-models-json <path>`)
 *      to enrich:
 *        - Image `image_edits` output profiles & full `parameters` constraints
 *          (`operations`, `requires_format`, `disallowed_formats_when`, `mask_asset_id`, `markup_asset_id`, `task`)
 *        - Upcoming/inactive models with full schemas (e.g. `hy-3d-3.6` with 10 ops & 27 params)
 *
 * Usage:
 *   node scripts/sync-amr.mjs
 *   node scripts/sync-amr.mjs --amr-repo /path/to/amr
 *   node scripts/sync-amr.mjs --check
 *   node scripts/sync-amr.mjs --from-file /path/to/catalog.json --output /tmp/out.ts
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const pkgDir = path.resolve(scriptDir, '..');
const defaultOutput = path.join(pkgDir, 'src/capabilities/snapshot.generated.ts');
const defaultOrigin = 'https://amr-api.open-design.ai';

function parseArgs(argv) {
  const opts = {
    origin: defaultOrigin,
    output: defaultOutput,
    check: false,
    fromFile: undefined,
    amrRepo: undefined,
    amrModelsJson: undefined,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--check') opts.check = true;
    else if (arg === '--origin' && argv[i + 1]) opts.origin = argv[++i];
    else if (arg === '--output' && argv[i + 1]) opts.output = path.resolve(argv[++i]);
    else if (arg === '--from-file' && argv[i + 1]) opts.fromFile = path.resolve(argv[++i]);
    else if (arg === '--amr-repo' && argv[i + 1]) opts.amrRepo = path.resolve(argv[++i]);
    else if (arg === '--amr-models-json' && argv[i + 1]) opts.amrModelsJson = path.resolve(argv[++i]);
    else if (arg === '--help' || arg === '-h') {
      console.log('Usage: sync-amr.mjs [--origin URL] [--amr-repo DIR] [--amr-models-json FILE] [--from-file FILE] [--output FILE] [--check]');
      process.exit(0);
    }
  }
  return opts;
}

function canonicalKind(rawKind) {
  switch (rawKind) {
    case '3d':
    case '3d_generations':
      return '3d_generations';
    case 'world':
    case 'world_generations':
      return 'world_generations';
    case 'video':
      return 'video';
    case 'audio_speech':
      return 'audio_speech';
    case 'audio_music':
      return 'audio_music';
    case 'audio_sound_effects':
      return 'audio_sound_effects';
    default:
      return 'image';
  }
}

function convertOutputProfileEnvelope(raw) {
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.profiles) || raw.profiles.length === 0) {
    return undefined;
  }
  const profiles = [];
  let def;
  for (const item of raw.profiles) {
    if (!item || typeof item.aspect_ratio !== 'string' || typeof item.resolution !== 'string') continue;
    const pair = { aspect_ratio: item.aspect_ratio, resolution: item.resolution };
    profiles.push(pair);
    if (item.default === true && !def) def = pair;
  }
  if (profiles.length === 0) return undefined;
  let legacyAliases;
  if (Array.isArray(raw.legacy_aliases) && raw.legacy_aliases.length > 0) {
    const map = {};
    for (const alias of raw.legacy_aliases) {
      if (alias && typeof alias.alias === 'string' && typeof alias.aspect_ratio === 'string' && typeof alias.resolution === 'string') {
        map[alias.alias] = { aspect_ratio: alias.aspect_ratio, resolution: alias.resolution };
      }
    }
    if (Object.keys(map).length > 0) legacyAliases = map;
  }
  return {
    profiles,
    ...(def ? { default: def } : {}),
    ...(legacyAliases ? { legacyAliases } : {}),
  };
}

function extractImageCapabilitiesFromAmrEntry(amrEntry) {
  const md = amrEntry?.metadata;
  if (!md || typeof md !== 'object') return undefined;
  const out = {};
  if (typeof md.max_input_images === 'number') {
    out.max_input_images = md.max_input_images;
    out.edits = md.max_input_images > 0;
  }
  if (Array.isArray(md.sizes) && md.sizes.length > 0) {
    out.sizes = md.sizes.filter(v => typeof v === 'string');
  }
  if (md.quality && typeof md.quality === 'object' && Array.isArray(md.quality.values)) {
    out.quality = {
      values: md.quality.values.filter(v => typeof v === 'string'),
      ...(typeof md.quality.default === 'string' ? { default: md.quality.default } : {}),
    };
  }
  if (md.output_profiles && typeof md.output_profiles === 'object') {
    const generations = convertOutputProfileEnvelope(md.output_profiles.image_generations);
    const edits = convertOutputProfileEnvelope(md.output_profiles.image_edits);
    if (generations || edits) {
      out.profiles = {
        ...(generations ? { generations } : {}),
        ...(edits ? { edits } : {}),
      };
    }
  }
  if (md.parameters && typeof md.parameters === 'object' && Object.keys(md.parameters).length > 0) {
    out.parameters = md.parameters;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

async function loadPublicCatalog(opts) {
  if (opts.fromFile) {
    const raw = await fs.readFile(opts.fromFile, 'utf8');
    return JSON.parse(raw);
  }
  const url = `${opts.origin.replace(/\/+$/, '')}/api/v1/public/media/catalog`;
  const res = await fetch(url, {
    headers: { Accept: 'application/json' },
  });
  if (!res.ok) {
    throw new Error(`Failed to fetch ${url}: HTTP ${res.status}`);
  }
  return res.json();
}

async function loadAmrModelsMap(opts) {
  let rawText;
  if (opts.amrModelsJson) {
    rawText = await fs.readFile(opts.amrModelsJson, 'utf8');
  } else if (opts.amrRepo) {
    rawText = execFileSync('git', ['-C', opts.amrRepo, 'show', 'origin/main:data/json/models.json'], {
      encoding: 'utf8',
      maxBuffer: 32 * 1024 * 1024,
    });
  } else {
    // Auto-detect sibling `../amr` repo when present in workspace for convenience.
    const candidate = path.resolve(pkgDir, '..', '..', '..', 'amr');
    try {
      await fs.access(path.join(candidate, '.git'));
      rawText = execFileSync('git', ['-C', candidate, 'show', 'origin/main:data/json/models.json'], {
        encoding: 'utf8',
        maxBuffer: 32 * 1024 * 1024,
      });
    } catch {
      return new Map();
    }
  }
  const parsed = JSON.parse(rawText);
  const list = Array.isArray(parsed) ? parsed : (parsed.models || Object.values(parsed));
  const map = new Map();
  for (const item of list) {
    if (item && typeof item.model_id === 'string') {
      map.set(item.model_id, item);
    }
  }
  return map;
}

function extractProfilesFromPublicInputSchema(inputSchema) {
  const oneOf = inputSchema?.properties?.output?.oneOf;
  if (!Array.isArray(oneOf) || oneOf.length === 0) return undefined;
  const profiles = [];
  const seen = new Set();
  for (const branch of oneOf) {
    const ar = branch?.properties?.aspect_ratio?.const;
    const res = branch?.properties?.resolution?.const;
    if (typeof ar !== 'string' || typeof res !== 'string') continue;
    const key = `${ar}\0${res}`;
    if (seen.has(key)) continue;
    seen.add(key);
    profiles.push({ aspect_ratio: ar, resolution: res });
  }
  return profiles.length > 0 ? { profiles } : undefined;
}

function compactPublicInputSchema(inputSchema, kind) {
  if (!inputSchema || typeof inputSchema !== 'object') return undefined;
  const props = inputSchema.properties && typeof inputSchema.properties === 'object'
    ? { ...inputSchema.properties }
    : undefined;
  if (kind === 'image' && props) {
    // Verbose `output.oneOf` pairs are already stored compactly in `imageCapabilities.profiles`.
    delete props.output;
  }
  return {
    ...(typeof inputSchema.type === 'string' ? { type: inputSchema.type } : {}),
    ...(Array.isArray(inputSchema.required) ? { required: inputSchema.required } : {}),
    ...(Array.isArray(inputSchema.anyOf) ? { anyOf: inputSchema.anyOf } : {}),
    ...(props ? { properties: props } : {}),
  };
}

function buildSnapshotData(publicCatalog, amrMap, origin) {
  const models = {};

  for (const raw of publicCatalog.models || []) {
    if (!raw || typeof raw.model !== 'string' || typeof raw.kind !== 'string') continue;
    const kind = canonicalKind(raw.kind);
    const amrEntry = amrMap.get(raw.model);
    let imageCapabilities = kind === 'image' ? extractImageCapabilitiesFromAmrEntry(amrEntry) : undefined;
    if (kind === 'image') {
      const publicGenProfiles = extractProfilesFromPublicInputSchema(raw.input_schema);
      if (publicGenProfiles && !imageCapabilities?.profiles?.generations) {
        imageCapabilities = {
          ...(imageCapabilities ?? {}),
          profiles: {
            ...(imageCapabilities?.profiles ?? {}),
            generations: publicGenProfiles,
          },
        };
      }
    }
    const compactedInputSchema = compactPublicInputSchema(raw.input_schema, kind);

    models[raw.model] = {
      model: raw.model,
      ...(typeof raw.name === 'string' ? { name: raw.name } : {}),
      kind,
      ...(typeof amrEntry?.metadata?.display_name === 'string' && amrEntry.metadata.display_name.trim()
        ? { displayName: amrEntry.metadata.display_name.trim() }
        : typeof raw.name === 'string' && raw.name.trim() && raw.name.trim() !== raw.model
          ? { displayName: raw.name.trim() }
          : {}),
      status: 'active',
      ...(typeof raw.description === 'string' ? { description: raw.description } : {}),
      ...(typeof raw.llm_description === 'string' ? { llmDescription: raw.llm_description } : {}),
      ...(Array.isArray(raw.recommended_capabilities) ? { recommendedCapabilities: raw.recommended_capabilities } : {}),
      ...(Array.isArray(raw.endpoints) ? { endpoints: raw.endpoints } : {}),
      ...(raw.limits && typeof raw.limits === 'object' ? { limits: raw.limits } : {}),
      ...(raw.pricing && typeof raw.pricing === 'object' ? { pricing: raw.pricing } : {}),
      ...(typeof raw.voices_count === 'number' ? { voicesCount: raw.voices_count } : {}),
      ...(compactedInputSchema ? { inputSchema: compactedInputSchema } : {}),
      ...(imageCapabilities ? { imageCapabilities } : {}),
      ...(Array.isArray(amrEntry?.metadata?.operations) ? { operations: amrEntry.metadata.operations } : {}),
      ...(amrEntry?.metadata?.parameters_schema ? { parametersSchema: amrEntry.metadata.parameters_schema } : {}),
      ...(amrEntry?.metadata?.operation_schemas ? { operationSchemas: amrEntry.metadata.operation_schemas } : {}),
    };
  }

  // Merge upcoming/inactive spatial models from AMR models.json that already have rich schemas (e.g. `hy-3d-3.6`).
  for (const [modelId, amrEntry] of amrMap.entries()) {
    if (Object.hasOwn(models, modelId)) continue;
    const md = amrEntry?.metadata;
    if (!md || (!Array.isArray(md.operations) && !md.parameters_schema)) continue;
    const pricingKinds = amrEntry?.pricing?.kinds;
    let kind;
    let pricing;
    if (pricingKinds && typeof pricingKinds === 'object') {
      if (pricingKinds['3d_generations']) {
        kind = '3d_generations';
        const p = pricingKinds['3d_generations'];
        if (typeof p.unit === 'string' && typeof p.base?.rate === 'number') {
          pricing = { unit: p.unit, display: `$${p.base.rate} / task`, tiers: [] };
        }
      } else if (pricingKinds['world_generations']) {
        kind = 'world_generations';
        const p = pricingKinds['world_generations'];
        if (typeof p.unit === 'string' && typeof p.base?.rate === 'number') {
          pricing = { unit: p.unit, display: `$${p.base.rate} / task`, tiers: [] };
        }
      }
    }
    if (!kind) continue;
    const endpoints = kind === '3d_generations'
      ? [
          { method: 'POST', path: '/api/v1/media/3d/tasks' },
          { method: 'GET', path: '/api/v1/media/3d/tasks/{taskId}' },
          { method: 'GET', path: '/api/v1/media/3d/tasks/{taskId}/content' },
        ]
      : [
          { method: 'POST', path: '/api/v1/media/worlds/tasks' },
          { method: 'GET', path: '/api/v1/media/worlds/tasks/{taskId}' },
          { method: 'GET', path: '/api/v1/media/worlds/tasks/{taskId}/content' },
        ];
    const limits = md.limits && typeof md.limits === 'object'
      ? {
          ...(typeof md.limits.max_image_upload_bytes === 'number' ? { max_file_bytes: md.limits.max_image_upload_bytes } : {}),
          ...(typeof md.limits.max_file_bytes === 'number' ? { max_file_bytes: md.limits.max_file_bytes } : {}),
          ...(Array.isArray(md.limits.allowed_mime_types) ? { allowed_mime_types: md.limits.allowed_mime_types } : {}),
          ...(typeof md.limits.max_prompt_length === 'number' ? { max_prompt_length: md.limits.max_prompt_length } : {}),
          ...(typeof md.limits.motion_max_prompt_length === 'number' ? { motion_max_prompt_length: md.limits.motion_max_prompt_length } : {}),
        }
      : undefined;

    models[modelId] = {
      model: modelId,
      name: modelId,
      kind,
      ...(typeof md.display_name === 'string' ? { displayName: md.display_name } : {}),
      status: 'upcoming',
      ...(typeof md.description === 'string' ? { description: md.description } : {}),
      ...(typeof md.llm_description === 'string' ? { llmDescription: md.llm_description } : {}),
      ...(Array.isArray(md.recommended_capabilities) ? { recommendedCapabilities: md.recommended_capabilities } : {}),
      endpoints,
      ...(limits && Object.keys(limits).length ? { limits } : {}),
      ...(pricing ? { pricing } : {}),
      ...(Array.isArray(md.operations) ? { operations: md.operations } : {}),
      ...(md.parameters_schema ? { parametersSchema: md.parameters_schema } : {}),
      ...(md.operation_schemas ? { operationSchemas: md.operation_schemas } : {}),
    };
  }

  // Deterministic sorted key order
  const sortedModels = {};
  for (const key of Object.keys(models).sort((a, b) => a.localeCompare(b))) {
    sortedModels[key] = models[key];
  }

  return {
    catalogVersion: typeof publicCatalog.catalog_version === 'string' ? publicCatalog.catalog_version : 'unknown',
    origin,
    models: sortedModels,
  };
}

function renderSnapshotModule(snapshot, syncedAt) {
  const full = {
    catalogVersion: snapshot.catalogVersion,
    syncedAt,
    origin: snapshot.origin,
    models: snapshot.models,
  };
  return `/**
 * AUTO-GENERATED AMR MULTIMODAL CATALOG & PARAMETER SCHEMA SNAPSHOT.
 *
 * Generated by \`scripts/sync-amr.mjs\` from:
 *   - Live \`${snapshot.origin}/api/v1/public/media/catalog\` (version \`${snapshot.catalogVersion}\`)
 *   - Optional AMR \`data/json/models.json\` supplemental edit profiles & upcoming spatial schemas
 *
 * Do NOT hand-edit. Refresh with \`npm run sync:amr\` (or verify drift with \`npm run sync:amr -- --check\`).
 */

import type { AmrPublicCatalogSnapshot } from './types.ts';

function deepFreeze<T>(root: T): T {
  if (!root || typeof root !== 'object') return root;
  const stack: unknown[] = [root];
  while (stack.length > 0) {
    const current = stack.pop();
    if (!current || typeof current !== 'object' || Object.isFrozen(current)) continue;
    Object.freeze(current);
    if (Array.isArray(current)) {
      for (let i = 0; i < current.length; i++) {
        const item = current[i];
        if (item && typeof item === 'object') stack.push(item);
      }
    } else {
      for (const value of Object.values(current as Record<string, unknown>)) {
        if (value && typeof value === 'object') stack.push(value);
      }
    }
  }
  return root;
}

function createRawSnapshot(): AmrPublicCatalogSnapshot {
  return (
    ${JSON.stringify(full, null, 2)}
  ) as AmrPublicCatalogSnapshot;
}

let cachedSnapshot: AmrPublicCatalogSnapshot | undefined;

/**
 * Lazily instantiate and deeply freeze the baked-in AMR public catalog snapshot on first access.
 * Avoids eager cold-start allocation and recursive freezing during module evaluation.
 */
export function getAmrPublicCatalogSnapshot(): AmrPublicCatalogSnapshot {
  if (!cachedSnapshot) {
    cachedSnapshot = deepFreeze(createRawSnapshot());
  }
  return cachedSnapshot;
}

export const AMR_PUBLIC_CATALOG_SNAPSHOT: AmrPublicCatalogSnapshot = Object.freeze({
  get catalogVersion() {
    return getAmrPublicCatalogSnapshot().catalogVersion;
  },
  get syncedAt() {
    return getAmrPublicCatalogSnapshot().syncedAt;
  },
  get origin() {
    return getAmrPublicCatalogSnapshot().origin;
  },
  get models() {
    return getAmrPublicCatalogSnapshot().models;
  },
});
`;
}

function stripSyncedAt(source) {
  return source.replace(/"syncedAt":\s*"[^"]*"/, '"syncedAt": "<ignored>"');
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const [publicCatalog, amrMap] = await Promise.all([
    loadPublicCatalog(opts),
    loadAmrModelsMap(opts),
  ]);
  const snapshot = buildSnapshotData(publicCatalog, amrMap, opts.origin);
  const syncedAt = new Date().toISOString();
  const rendered = renderSnapshotModule(snapshot, syncedAt);

  if (opts.check) {
    let existing = '';
    try {
      existing = await fs.readFile(opts.output, 'utf8');
    } catch {
      console.error(`[sync-amr] Snapshot missing at ${opts.output}`);
      process.exit(1);
    }
    if (stripSyncedAt(existing) !== stripSyncedAt(rendered)) {
      console.error('[sync-amr] Drift detected between live AMR catalog and snapshot.generated.ts! Run `npm run media-sdk:sync` to refresh.');
      process.exit(1);
    }
    console.log(`[sync-amr] Up to date (${Object.keys(snapshot.models).length} models, catalog_version=${snapshot.catalogVersion}).`);
    return;
  }

  await fs.mkdir(path.dirname(opts.output), { recursive: true });
  await fs.writeFile(opts.output, rendered, 'utf8');
  const activeCount = Object.values(snapshot.models).filter(m => m.status === 'active').length;
  const upcomingCount = Object.values(snapshot.models).filter(m => m.status === 'upcoming').length;
  console.log(`[sync-amr] Wrote ${opts.output}`);
  console.log(`  catalogVersion: ${snapshot.catalogVersion}`);
  console.log(`  models: ${Object.keys(snapshot.models).length} total (${activeCount} active live + ${upcomingCount} upcoming from AMR models.json)`);
}

main().catch(err => {
  console.error('[sync-amr] Failed:', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
