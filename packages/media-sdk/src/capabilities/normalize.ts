/**
 * Unified AMR capability normalization, UI/Agent parameter discovery,
 * and opt-in request preparation & validation across all 5 modalities
 * (`image`, `video`, `audio`, `3d`, `world`).
 *
 * Architectural guarantees:
 *   1. Strict `server-wins`: live authenticated `/api/v1/media/models` capabilities always take
 *      precedence over public catalog, baked-in snapshot, and curated registry fallbacks.
 *   2. Zero runtime dependency on deprecated `expand=schema` or `/models/:model/schema`.
 *   3. Clean separation from transport: `prepareModelParameters` and `validateModelParameters` are
 *      opt-in helpers for UIs, Agents/MCP, and preflight checks; raw transport `submit()` / `resume()`
 *      never falsely rejects legacy task resumes or newly opened AMR server parameters.
 *   4. Runtime-agnostic: zero `node:*` imports.
 */

import { MediaSdkError } from '../errors.ts';
import {
  defaultAmrRegistry,
  emptyMediaRegistry,
  getRegistryModelFallbackOverride,
} from '../registry/index.ts';
import type {
  ImageParameterSpec,
  MediaCatalogModel,
  MediaInputLimits,
  MediaModality,
  MediaModelKind,
  MediaRegistry,
  MediaSpeechVoice,
  OmniReferenceTaskType,
  OutputProfile,
  OutputProfileEnvelope,
  VideoImageRole,
} from '../types.ts';
import { getAmrPublicCatalogSnapshot } from './snapshot.generated.ts';
import {
  canonicalModelKind,
  classifyParameterTier,
  formatResolutionLabel,
  humanizeParameterKey,
  inferJsonSchemaFieldType,
  mapWireKeyToStandard,
  modalityForKind,
  sortQualityValues,
  sortResolutions,
} from './taxonomy.ts';
import type {
  AmrPublicCatalogSnapshot,
  AmrSnapshotModel,
  CapabilityFieldChoice,
  CompactImageResolutionGroup,
  CompactModelParameterField,
  CompactModelParameterSummary,
  GetModelFieldsOptions,
  MediaParameterField,
  ModelInputContract,
  NormalizedAudioCapabilities,
  NormalizedImageCapabilities,
  NormalizedMediaModel,
  NormalizedSpatialCapabilities,
  NormalizedVideoCapabilities,
  NormalizeModelOptions,
  ParameterValidationIssue,
  ParameterValidationResult,
  PreparedParametersResult,
  PrepareParametersOptions,
  PublicCatalogEndpoint,
  PublicCatalogModel,
  SpatialOperationSpec,
} from './types.ts';

const IMAGE_ENVELOPE_SKIP_KEYS: ReadonlySet<string> = new Set([
  'model',
  'prompt',
  'images',
  'image',
  'image_asset_ids',
  'output',
  'size',
  'quality',
  'aspect_ratio',
  'resolution',
  'parameters',
]);

const VIDEO_HANDLED_PUBLIC_KEYS: ReadonlySet<string> = new Set([
  'model',
  'prompt',
  'images',
  'videos',
  'audios',
  'ratio',
  'resolution',
  'duration',
  'generate_audio',
  'output_format',
  'watermark',
  'return_last_frame',
  'omni_reference_task_type',
  'parameters',
]);

const DEFAULT_VIDEO_IMAGE_ROLES: readonly VideoImageRole[] = Object.freeze([
  'first_frame',
  'last_frame',
  'reference',
]);

const DEFAULT_OMNI_TASK_TYPES: readonly OmniReferenceTaskType[] = Object.freeze([
  'auto',
  'reference',
  'edit',
  'extend',
]);

const STANDARD_3D_BASE_OPS: readonly string[] = Object.freeze([
  'text_to_model',
  'image_to_model',
  'multiview_to_model',
]);

const normalizedModelRegistries = new WeakMap<NormalizedMediaModel, MediaRegistry>();

function resolveActiveRegistry(registryOption: MediaRegistry | false | undefined): {
  readonly registry: MediaRegistry;
  readonly active: boolean;
} {
  if (registryOption === false || registryOption === emptyMediaRegistry) {
    return { registry: emptyMediaRegistry, active: false };
  }
  return { registry: registryOption ?? defaultAmrRegistry, active: true };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function hasNonEmptyValue(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value === 'string') return value.trim().length > 0;
  if (Array.isArray(value)) {
    return value.length > 0 && value.some(item => item !== undefined && item !== null && (typeof item !== 'string' || item.trim().length > 0));
  }
  return true;
}

function publishedStrings(
  raw: unknown,
  fallbackFirst = false,
): { values: string[]; default?: string } | undefined {
  const envelope = isRecord(raw) ? raw : undefined;
  const rawValues = Array.isArray(raw) ? raw : Array.isArray(envelope?.values) ? envelope.values : undefined;
  if (!rawValues) return undefined;
  const values = [
    ...new Set(
      rawValues
        .filter((v): v is string => typeof v === 'string')
        .map(v => v.trim())
        .filter(Boolean),
    ),
  ];
  if (!values.length) return undefined;
  const rawDefault = typeof envelope?.default === 'string' ? envelope.default.trim() : undefined;
  const def = rawDefault && values.includes(rawDefault)
    ? rawDefault
    : fallbackFirst && Array.isArray(raw)
      ? values[0]
      : undefined;
  return { values, ...(def !== undefined ? { default: def } : {}) };
}

function publishedDurations(
  raw: unknown,
): { values: number[]; default?: number; contiguous: boolean; min: number; max: number } | undefined {
  const envelope = isRecord(raw) ? raw : undefined;
  const rawValues = Array.isArray(raw) ? raw : Array.isArray(envelope?.values) ? envelope.values : undefined;
  if (!rawValues) return undefined;
  const unique = [
    ...new Set(
      rawValues.filter((v): v is number => typeof v === 'number' && Number.isInteger(v) && v > 0),
    ),
  ];
  if (!unique.length) return undefined;
  // Preserve AMR's ordering before sorting (first element is default, e.g. [5, 4, 6, ...]).
  // If server envelope default was non-positive (e.g. happywan's leaked -1), align with AMR video.ts (prefer 5s, else first).
  const rawDefault = envelope?.default;
  const def = typeof rawDefault === 'number' && unique.includes(rawDefault)
    ? rawDefault
    : typeof rawDefault === 'number' && rawDefault <= 0
      ? (unique.includes(5) ? 5 : unique[0])
      : Array.isArray(raw)
        ? unique[0]
        : undefined;
  const values = [...unique].sort((a, b) => a - b);
  const contiguous = values.length > 4 && values.every((v, i) => v === values[0] + i);
  return {
    values,
    ...(def !== undefined ? { default: def } : {}),
    contiguous,
    min: values[0],
    max: values[values.length - 1],
  };
}

function parseProfileEnvelope(raw: unknown): OutputProfileEnvelope | undefined {
  if (!isRecord(raw) || !Array.isArray(raw.profiles)) return undefined;
  const seen = new Set<string>();
  const profiles: OutputProfile[] = [];
  for (const item of raw.profiles) {
    if (
      !isRecord(item) ||
      typeof item.aspect_ratio !== 'string' ||
      !item.aspect_ratio.trim() ||
      typeof item.resolution !== 'string' ||
      !item.resolution.trim()
    ) {
      continue;
    }
    const key = `${item.aspect_ratio}\0${item.resolution}`;
    if (seen.has(key)) continue;
    seen.add(key);
    profiles.push({ aspect_ratio: item.aspect_ratio, resolution: item.resolution });
  }
  if (!profiles.length) return undefined;
  const rawDefault = isRecord(raw.default) ? raw.default : undefined;
  const def =
    rawDefault &&
    typeof rawDefault.aspect_ratio === 'string' &&
    typeof rawDefault.resolution === 'string'
      ? profiles.find(
          p => p.aspect_ratio === rawDefault.aspect_ratio && p.resolution === rawDefault.resolution,
        )
      : undefined;
  let legacyAliases: Record<string, OutputProfile> | undefined;
  if (isRecord(raw.legacyAliases)) {
    const aliases: Record<string, OutputProfile> = {};
    for (const [token, target] of Object.entries(raw.legacyAliases)) {
      if (
        !token.trim() ||
        !isRecord(target) ||
        typeof target.aspect_ratio !== 'string' ||
        typeof target.resolution !== 'string'
      ) {
        continue;
      }
      const matched = profiles.find(
        p => p.aspect_ratio === target.aspect_ratio && p.resolution === target.resolution,
      );
      if (matched) aliases[token] = matched;
    }
    if (Object.keys(aliases).length) legacyAliases = aliases;
  }
  return {
    profiles,
    ...(def ? { default: def } : {}),
    ...(legacyAliases ? { legacyAliases } : {}),
  };
}

function extractProfilesFromPublicSchema(inputSchema: unknown): OutputProfileEnvelope | undefined {
  if (!isRecord(inputSchema) || !isRecord(inputSchema.properties)) return undefined;
  const output = inputSchema.properties.output;
  if (!isRecord(output) || !Array.isArray(output.oneOf)) return undefined;
  const seen = new Set<string>();
  const profiles: OutputProfile[] = [];
  for (const branch of output.oneOf) {
    if (!isRecord(branch) || !isRecord(branch.properties)) continue;
    const ar = isRecord(branch.properties.aspect_ratio) ? branch.properties.aspect_ratio.const : undefined;
    const res = isRecord(branch.properties.resolution) ? branch.properties.resolution.const : undefined;
    if (typeof ar !== 'string' || typeof res !== 'string') continue;
    const key = `${ar}\0${res}`;
    if (seen.has(key)) continue;
    seen.add(key);
    profiles.push({ aspect_ratio: ar, resolution: res });
  }
  return profiles.length ? { profiles } : undefined;
}

function parseStringListMap(raw: unknown): Record<string, readonly string[]> | undefined {
  if (!isRecord(raw)) return undefined;
  const out: Record<string, readonly string[]> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!Array.isArray(value)) continue;
    const list = value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
    if (list.length) out[key] = list;
  }
  return Object.keys(out).length ? out : undefined;
}

function parseImageParameterSpec(raw: unknown): ImageParameterSpec | undefined {
  if (!isRecord(raw)) return undefined;
  const validTypes = new Set(['enum', 'integer', 'number', 'boolean', 'asset', 'string']);
  const rawType = Array.isArray(raw.type)
    ? raw.type.find((t): t is string => typeof t === 'string' && t !== 'null')
    : raw.type;
  let type: ImageParameterSpec['type'] | undefined;
  if (typeof rawType === 'string' && validTypes.has(rawType)) {
    type = rawType as ImageParameterSpec['type'];
  } else if (Array.isArray(raw.enum) && raw.enum.length > 0 && rawType !== 'boolean') {
    type = 'enum';
  }
  if (!type) return undefined;
  const values = Array.isArray(raw.values)
    ? raw.values.filter((v): v is string => typeof v === 'string')
    : Array.isArray(raw.enum)
      ? raw.enum.filter((v): v is string => typeof v === 'string')
      : undefined;
  if (values?.length && type === 'string') {
    type = 'enum';
  }
  const min = typeof raw.min === 'number' ? raw.min : typeof raw.minimum === 'number' ? raw.minimum : undefined;
  const max = typeof raw.max === 'number' ? raw.max : typeof raw.maximum === 'number' ? raw.maximum : undefined;
  const def =
    typeof raw.default === 'string' || typeof raw.default === 'number' || typeof raw.default === 'boolean'
      ? raw.default
      : undefined;
  const operations = Array.isArray(raw.operations)
    ? raw.operations.filter(
        (op): op is 'image_generations' | 'image_edits' =>
          op === 'image_generations' || op === 'image_edits',
      )
    : undefined;
  const requiresFormat = Array.isArray(raw.requires_format)
    ? raw.requires_format.filter((f): f is string => typeof f === 'string')
    : undefined;
  const disallowedFormatsWhen = parseStringListMap(raw.disallowed_formats_when);
  const requiredInputMimeTypesWhen = parseStringListMap(raw.required_input_mime_types_when);
  return {
    type,
    ...(values?.length ? { values } : {}),
    ...(min !== undefined ? { min } : {}),
    ...(max !== undefined ? { max } : {}),
    ...(def !== undefined ? { default: def } : {}),
    ...(operations?.length ? { operations } : {}),
    ...(requiresFormat?.length ? { requires_format: requiresFormat } : {}),
    ...(disallowedFormatsWhen ? { disallowed_formats_when: disallowedFormatsWhen } : {}),
    ...(requiredInputMimeTypesWhen ? { required_input_mime_types_when: requiredInputMimeTypesWhen } : {}),
  };
}

function parseAudioBoolean(value: unknown): boolean | undefined {
  if (typeof value === 'boolean') return value;
  if (typeof value !== 'string') return undefined;
  const normalized = value.trim().toLowerCase();
  if (['true', 'on', 'with_audio', 'yes', '1'].includes(normalized)) return true;
  if (['false', 'off', 'without_audio', 'no', '0'].includes(normalized)) return false;
  return undefined;
}

function parsePublishedAudio(raw: unknown): { values: boolean[]; default?: boolean } | undefined {
  if (isRecord(raw) && raw.const !== undefined) {
    const parsed = parseAudioBoolean(raw.const);
    return parsed !== undefined ? { values: [parsed], default: parsed } : undefined;
  }
  if (isRecord(raw) && Array.isArray(raw.enum)) {
    const values = [...new Set(raw.enum.map(parseAudioBoolean).filter((v): v is boolean => v !== undefined))];
    if (!values.length) return undefined;
    const def = parseAudioBoolean(raw.default);
    return { values, ...(def !== undefined ? { default: def } : {}) };
  }
  if (Array.isArray(raw)) {
    const values = [...new Set(raw.map(parseAudioBoolean).filter((v): v is boolean => v !== undefined))];
    if (!values.length) return undefined;
    return { values, default: values[0] };
  }
  if (isRecord(raw) && Array.isArray(raw.values)) {
    const values = [...new Set(raw.values.map(parseAudioBoolean).filter((v): v is boolean => v !== undefined))];
    if (!values.length) return undefined;
    const def = raw.default !== undefined ? parseAudioBoolean(raw.default) : undefined;
    return { values, ...(def !== undefined ? { default: def } : {}) };
  }
  return undefined;
}

function readSchemaOperations(rawProp: Record<string, unknown>): readonly string[] | undefined {
  const rawOps = Array.isArray(rawProp.operations)
    ? rawProp.operations
    : Array.isArray(rawProp['x-operations'])
      ? rawProp['x-operations']
      : undefined;
  if (!rawOps) return undefined;
  const ops = rawOps.filter((op): op is string => typeof op === 'string' && op.trim().length > 0);
  return ops.length ? ops : undefined;
}

function buildSchemaFieldFromJsonSchema(
  key: string,
  rawProp: Record<string, unknown>,
  required: boolean,
  modality: MediaModality,
  location: 'top_level' | 'parameters',
  uiOrder: number,
  fallbackOps?: readonly string[],
): MediaParameterField {
  const enumValues = Array.isArray(rawProp.enum)
    ? rawProp.enum.filter(
        (v): v is string | number | boolean =>
          typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean',
      )
    : undefined;
  const type = inferJsonSchemaFieldType(rawProp, enumValues);
  const standardKey = mapWireKeyToStandard(key);
  const tier = classifyParameterTier(modality, key, standardKey);
  const def =
    typeof rawProp.default === 'string' ||
    typeof rawProp.default === 'number' ||
    typeof rawProp.default === 'boolean'
      ? rawProp.default
      : undefined;
  const min = typeof rawProp.minimum === 'number' ? rawProp.minimum : undefined;
  const max = typeof rawProp.maximum === 'number' ? rawProp.maximum : undefined;
  const step = typeof rawProp.multipleOf === 'number' ? rawProp.multipleOf : type === 'integer' ? 1 : undefined;
  const description = typeof rawProp.description === 'string' ? rawProp.description.trim() : undefined;

  let nestedFields: MediaParameterField[] | undefined;
  if (type === 'object' && isRecord(rawProp.properties)) {
    const nestedReq = Array.isArray(rawProp.required)
      ? rawProp.required.filter((r): r is string => typeof r === 'string')
      : [];
    nestedFields = extractSchemaPropertyFields(
      rawProp.properties,
      nestedReq,
      modality,
      'parameters',
      new Set(),
      0,
    );
  }

  let minItems: number | undefined;
  let maxItems: number | undefined;
  let itemField: MediaParameterField | undefined;
  if (type === 'array') {
    if (typeof rawProp.minItems === 'number' && Number.isInteger(rawProp.minItems) && rawProp.minItems >= 0) {
      minItems = rawProp.minItems;
    }
    if (typeof rawProp.maxItems === 'number' && Number.isInteger(rawProp.maxItems) && rawProp.maxItems >= 0) {
      maxItems = rawProp.maxItems;
    }
    if (isRecord(rawProp.items)) {
      itemField = buildSchemaFieldFromJsonSchema(
        `${key}[]`,
        rawProp.items,
        false,
        modality,
        'parameters',
        0,
      );
    }
  }

  const choices: CapabilityFieldChoice[] | undefined =
    enumValues && enumValues.length > 0 && type !== 'boolean'
      ? enumValues.map(value => ({ value, label: String(value) }))
      : undefined;

  const ops = readSchemaOperations(rawProp) ?? fallbackOps;

  return {
    key,
    ...(standardKey ? { standardKey } : {}),
    tier,
    location,
    label: humanizeParameterKey(key),
    type,
    required,
    ...(def !== undefined ? { default: def } : {}),
    ...(choices ? { choices } : {}),
    ...(min !== undefined ? { min } : {}),
    ...(max !== undefined ? { max } : {}),
    ...(step !== undefined ? { step } : {}),
    ...(minItems !== undefined ? { minItems } : {}),
    ...(maxItems !== undefined ? { maxItems } : {}),
    ...(itemField ? { itemField } : {}),
    ...(description ? { description } : {}),
    ...(ops ? { operations: ops } : {}),
    ...(nestedFields?.length ? { nestedFields } : {}),
    uiOrder,
  };
}

function extractSchemaPropertyFields(
  properties: Record<string, unknown>,
  requiredList: readonly string[],
  modality: MediaModality,
  location: 'top_level' | 'parameters',
  skipKeys: ReadonlySet<string>,
  startOrder: number,
  operationScopes?: Readonly<Record<string, readonly string[]>>,
): MediaParameterField[] {
  const requiredSet = new Set(requiredList);
  const fields: MediaParameterField[] = [];
  let order = startOrder;

  for (const [key, rawProp] of Object.entries(properties)) {
    if (skipKeys.has(key) || !isRecord(rawProp)) continue;
    const fallbackOps = operationScopes && Object.hasOwn(operationScopes, key) ? operationScopes[key] : undefined;
    fields.push(
      buildSchemaFieldFromJsonSchema(
        key,
        rawProp,
        requiredSet.has(key),
        modality,
        location,
        order++,
        fallbackOps,
      ),
    );
  }

  return fields;
}

function defaultEndpointsForKind(kind: MediaModelKind, supportsEdits?: boolean, supportsLastFrame?: boolean): PublicCatalogEndpoint[] {
  switch (kind) {
    case 'image':
      return [
        { method: 'POST', path: '/api/v1/media/images/generations' },
        ...(supportsEdits ? [{ method: 'POST', path: '/api/v1/media/images/edits' }] : []),
        { method: 'GET', path: '/api/v1/media/images/tasks/{taskId}' },
        { method: 'DELETE', path: '/api/v1/media/images/tasks/{taskId}' },
      ];
    case 'video':
      return [
        { method: 'POST', path: '/api/v1/media/videos/tasks' },
        { method: 'GET', path: '/api/v1/media/videos/tasks/{taskId}' },
        { method: 'GET', path: '/api/v1/media/videos/tasks/{taskId}/content' },
        ...(supportsLastFrame
          ? [{ method: 'GET', path: '/api/v1/media/videos/tasks/{taskId}/last-frame' }]
          : []),
      ];
    case 'audio_speech':
      return [
        { method: 'POST', path: '/api/v1/media/audio/speech' },
        { method: 'GET', path: '/api/v1/media/audio/tasks/{taskId}' },
      ];
    case 'audio_music':
      return [
        { method: 'POST', path: '/api/v1/media/audio/music' },
        { method: 'GET', path: '/api/v1/media/audio/tasks/{taskId}' },
      ];
    case 'audio_sound_effects':
      return [
        { method: 'POST', path: '/api/v1/media/audio/sound-effects' },
        { method: 'GET', path: '/api/v1/media/audio/tasks/{taskId}' },
      ];
    case '3d_generations':
      return [
        { method: 'POST', path: '/api/v1/media/3d/tasks' },
        { method: 'GET', path: '/api/v1/media/3d/tasks/{taskId}' },
        { method: 'GET', path: '/api/v1/media/3d/tasks/{taskId}/content' },
      ];
    case 'world_generations':
      return [
        { method: 'POST', path: '/api/v1/media/worlds/tasks' },
        { method: 'GET', path: '/api/v1/media/worlds/tasks/{taskId}' },
        { method: 'GET', path: '/api/v1/media/worlds/tasks/{taskId}/content' },
      ];
  }
}

function deriveSpatialParamOperationScopes(
  paramProps: Record<string, unknown> | undefined,
  operationSchemas: Record<string, Record<string, unknown>> | undefined,
  registryScopes: Readonly<Record<string, readonly string[]>> | undefined,
): Record<string, readonly string[]> | undefined {
  const scopes: Record<string, string[]> = {};
  const schemaDefinedKeys = new Set<string>();

  if (paramProps) {
    for (const [key, rawProp] of Object.entries(paramProps)) {
      if (!isRecord(rawProp)) continue;
      const ops = readSchemaOperations(rawProp);
      if (ops?.length) {
        scopes[key] = [...ops];
        schemaDefinedKeys.add(key);
      }
    }
  }

  if (operationSchemas) {
    for (const [op, rawSchema] of Object.entries(operationSchemas)) {
      if (!isRecord(rawSchema) || !isRecord(rawSchema.properties)) continue;
      const paramsNode = rawSchema.properties.parameters;
      if (!isRecord(paramsNode) || !isRecord(paramsNode.properties)) continue;
      for (const paramKey of Object.keys(paramsNode.properties)) {
        if (schemaDefinedKeys.has(paramKey)) continue;
        const list = scopes[paramKey] ?? [];
        if (!list.includes(op)) list.push(op);
        scopes[paramKey] = list;
      }
    }
  }

  // Fallback-only registry scopes for keys not already scoped by schema
  if (registryScopes) {
    for (const [key, ops] of Object.entries(registryScopes)) {
      if (!Object.hasOwn(scopes, key) && ops.length > 0) {
        scopes[key] = [...ops];
      }
    }
  }

  return Object.keys(scopes).length > 0 ? scopes : undefined;
}

function parseSpatialOperationSpecs(
  modelId: string,
  operations: readonly string[],
  operationSchemas: Record<string, Record<string, unknown>> | undefined,
  registry: MediaRegistry,
  meshFaceOperations?: readonly string[],
): Record<string, SpatialOperationSpec> {
  const specs: Record<string, SpatialOperationSpec> = {};
  const fallback = registry.getSpatialFallback(modelId);
  const baseOpsSet = meshFaceOperations ? new Set<string>(meshFaceOperations) : undefined;

  for (const op of operations) {
    const rawSchema = operationSchemas?.[op];
    const reqTopLevel: string[] = [];
    const reqParams: string[] = [];
    const anyOfParams: string[][] = [];
    const anyOfTopOrParams: string[][] = [];
    let maxPromptLength: number | undefined;

    if (isRecord(rawSchema)) {
      if (Array.isArray(rawSchema.required)) {
        for (const r of rawSchema.required) {
          if (typeof r === 'string' && r !== 'parameters') reqTopLevel.push(r);
        }
      }
      if (Array.isArray(rawSchema.anyOf)) {
        for (const branch of rawSchema.anyOf) {
          if (!isRecord(branch)) continue;
          const group: string[] = [];
          if (Array.isArray(branch.required)) {
            for (const r of branch.required) {
              if (typeof r === 'string' && r !== 'parameters') group.push(r);
            }
          }
          if (isRecord(branch.properties) && isRecord(branch.properties.parameters)) {
            const pReq = branch.properties.parameters.required;
            if (Array.isArray(pReq)) {
              for (const r of pReq) {
                if (typeof r === 'string') group.push(`parameters.${r}`);
              }
            }
          }
          if (group.length) anyOfTopOrParams.push(group);
        }
      }
      if (isRecord(rawSchema.properties)) {
        if (isRecord(rawSchema.properties.prompt) && typeof rawSchema.properties.prompt.maxLength === 'number') {
          maxPromptLength = rawSchema.properties.prompt.maxLength;
        }
        if (isRecord(rawSchema.properties.parameters)) {
          const p = rawSchema.properties.parameters;
          if (Array.isArray(p.required)) {
            for (const r of p.required) {
              if (typeof r === 'string') reqParams.push(r);
            }
          }
          if (Array.isArray(p.anyOf)) {
            for (const branch of p.anyOf) {
              if (isRecord(branch) && Array.isArray(branch.required)) {
                const group = branch.required.filter((r): r is string => typeof r === 'string');
                if (group.length) anyOfParams.push(group);
              }
            }
          }
        }
      }
    }

    const regReq = fallback?.operationRequirements?.[op];
    if (regReq) {
      if (regReq.requiredParams?.length && reqParams.length === 0) {
        reqParams.push(...regReq.requiredParams);
      }
      if (regReq.anyOfParams?.length && anyOfParams.length === 0) {
        for (const grp of regReq.anyOfParams) anyOfParams.push([...grp]);
      }
      if (regReq.maxPromptLength !== undefined && maxPromptLength === undefined) {
        maxPromptLength = regReq.maxPromptLength;
      }
    }

    specs[op] = {
      operation: op,
      ...(reqTopLevel.length ? { requiredTopLevel: reqTopLevel } : {}),
      ...(reqParams.length ? { requiredParams: reqParams } : {}),
      ...(anyOfTopOrParams.length ? { anyOfTopLevelOrParams: anyOfTopOrParams } : {}),
      ...(anyOfParams.length ? { anyOfParams } : {}),
      ...(maxPromptLength !== undefined ? { maxPromptLength } : {}),
      ...(baseOpsSet ? { acceptsMeshFaceParam: baseOpsSet.has(op) } : {}),
    };
  }
  return specs;
}

/**
 * Normalize ANY AMR model row (authenticated `/models`, public `/public/media/catalog`,
 * or baked-in snapshot) into ONE unified, UI- & Agent-ready `NormalizedMediaModel`.
 */
export function normalizeMediaModel(
  rawModel: MediaCatalogModel,
  options: NormalizeModelOptions = {},
): NormalizedMediaModel {
  const snapshot = options.snapshot === false ? undefined : (options.snapshot ?? getAmrPublicCatalogSnapshot());
  const { registry, active: registryActive } = resolveActiveRegistry(options.registry);
  const patchedRaw = registryActive ? registry.patchCatalogModel(rawModel) : rawModel;
  const registryOverride = registryActive
    ? getRegistryModelFallbackOverride(registry, patchedRaw.model)
    : undefined;
  const kind = canonicalModelKind(patchedRaw.kind);
  const modality = modalityForKind(kind);
  const snapEntry: AmrSnapshotModel | undefined = snapshot && Object.hasOwn(snapshot.models, patchedRaw.model)
    ? snapshot.models[patchedRaw.model]
    : undefined;
  const pubEntry: PublicCatalogModel | undefined = options.publicModel;
  const caps = isRecord(patchedRaw.capabilities) ? patchedRaw.capabilities : {};
  const livePublicInputSchema = isRecord(pubEntry?.input_schema) ? pubEntry.input_schema : undefined;
  const publicInputSchema = livePublicInputSchema ?? (isRecord(snapEntry?.inputSchema) ? snapEntry.inputSchema : undefined);
  const publicProps = isRecord(publicInputSchema?.properties) ? publicInputSchema.properties : undefined;
  const livePublicProps = isRecord(livePublicInputSchema?.properties) ? livePublicInputSchema.properties : undefined;

  // Merge limits (live server wins over public catalog wins over snapshot)
  const limits: MediaInputLimits = {
    ...(snapEntry?.limits ?? {}),
    ...(pubEntry?.limits ?? {}),
    ...(patchedRaw.limits ?? {}),
  };

  const pricing = pubEntry?.pricing ?? snapEntry?.pricing;
  const description = patchedRaw.description ?? pubEntry?.description ?? snapEntry?.description;
  const llmDescription = patchedRaw.llm_description ?? pubEntry?.llm_description ?? snapEntry?.llmDescription;
  const recommendedCapabilities = [
    ...(patchedRaw.recommended_capabilities ??
      pubEntry?.recommended_capabilities ??
      snapEntry?.recommendedCapabilities ??
      []),
  ];

  let image: NormalizedImageCapabilities | undefined;
  let video: NormalizedVideoCapabilities | undefined;
  let audio: NormalizedAudioCapabilities | undefined;
  let spatial: NormalizedSpatialCapabilities | undefined;
  let inputs: ModelInputContract;
  let resolvedSpatialParamSchema: Record<string, unknown> | undefined;
  let resolvedSpatialOpScopes: Record<string, readonly string[]> | undefined;

  if (kind === 'image') {
    const snapImg = snapEntry?.imageCapabilities;
    const rawProfiles = isRecord(caps.profiles) ? caps.profiles : undefined;
    const genProfile =
      parseProfileEnvelope(rawProfiles?.generations) ??
      parseProfileEnvelope(snapImg?.profiles?.generations) ??
      extractProfilesFromPublicSchema(publicInputSchema);
    const editProfile =
      parseProfileEnvelope(rawProfiles?.edits) ?? parseProfileEnvelope(snapImg?.profiles?.edits);
    const profiles =
      genProfile || editProfile
        ? {
            ...(genProfile ? { generations: genProfile } : {}),
            ...(editProfile ? { edits: editProfile } : {}),
          }
        : undefined;

    const sizes =
      publishedStrings(caps.sizes) ??
      publishedStrings(snapImg?.sizes) ??
      (isRecord(publicProps?.size) ? publishedStrings(publicProps.size.enum) : undefined);

    const rawQuality =
      publishedStrings(caps.quality) ??
      publishedStrings(snapImg?.quality) ??
      (isRecord(publicProps?.quality)
        ? publishedStrings({ values: publicProps.quality.enum, default: publicProps.quality.default })
        : undefined);
    const quality = rawQuality
      ? {
          values: sortQualityValues(rawQuality.values),
          ...(rawQuality.default ? { default: rawQuality.default } : {}),
        }
      : undefined;

    // Strict server-wins for `max_input_images` (including explicit 0!)
    const maxInputImages =
      typeof caps.max_input_images === 'number'
        ? caps.max_input_images
        : typeof snapImg?.max_input_images === 'number'
          ? snapImg.max_input_images
          : isRecord(publicProps?.images) && typeof publicProps.images.maxItems === 'number'
            ? publicProps.images.maxItems
            : caps.edits === true
              ? (registry.getImageReferenceCap(patchedRaw.model) ?? 1)
              : 0;
    const supportsEdits =
      typeof caps.edits === 'boolean'
        ? caps.edits
        : typeof snapImg?.edits === 'boolean'
          ? snapImg.edits
          : maxInputImages > 0;

    // Merge native image parameters: live server `capabilities.parameters` > snapshot `imageCapabilities.parameters` > public `input_schema` > fallback-only registry
    const nativeParameters: Record<string, ImageParameterSpec> = {};
    if (publicProps) {
      for (const [key, rawProp] of Object.entries(publicProps)) {
        if (IMAGE_ENVELOPE_SKIP_KEYS.has(key)) continue;
        const spec = parseImageParameterSpec(rawProp);
        if (spec) nativeParameters[key] = spec;
      }
    }
    if (snapImg?.parameters) {
      for (const [key, spec] of Object.entries(snapImg.parameters)) {
        const parsed = parseImageParameterSpec(spec);
        if (parsed) nativeParameters[key] = parsed;
      }
    }
    if (isRecord(caps.parameters)) {
      for (const [key, spec] of Object.entries(caps.parameters)) {
        const parsed = parseImageParameterSpec(spec);
        if (parsed) nativeParameters[key] = parsed;
      }
    }
    if (registryOverride?.imageParameters) {
      for (const [key, spec] of Object.entries(registryOverride.imageParameters)) {
        if (!Object.hasOwn(nativeParameters, key)) {
          nativeParameters[key] = spec;
        }
      }
    }

    const activeProfiles = genProfile ?? editProfile;
    const hasMultiRatioProfiles = Boolean(
      activeProfiles && new Set(activeProfiles.profiles.map(p => p.aspect_ratio)).size > 1,
    );

    image = {
      supportsEdits,
      maxInputImages,
      ...(profiles ? { profiles } : {}),
      hasMultiRatioProfiles,
      ...(sizes ? { sizes } : {}),
      ...(quality ? { quality } : {}),
      nativeParameters,
    };

    inputs = {
      acceptsImages: supportsEdits && maxInputImages > 0,
      maxImages: supportsEdits ? maxInputImages : 0,
      acceptsVideos: false,
      maxVideos: 0,
      acceptsAudios: false,
      maxAudios: 0,
      promptOptional: false,
      ...(limits.max_prompt_length !== undefined ? { maxPromptLength: limits.max_prompt_length } : {}),
      ...(limits.allowed_mime_types ? { allowedMimeTypes: [...limits.allowed_mime_types] } : {}),
      ...(limits.max_file_bytes !== undefined ? { maxFileBytes: limits.max_file_bytes } : {}),
      ...(nativeParameters.mask_asset_id ? { supportsMask: true } : {}),
      ...(nativeParameters.markup_asset_id ? { supportsMarkup: true } : {}),
    };
  } else if (kind === 'video') {
    const rawRatios =
      publishedStrings(caps.ratios, true) ??
      (isRecord(publicProps?.ratio) ? publishedStrings(publicProps.ratio.enum, true) : undefined);
    const rawResolutions =
      publishedStrings(caps.resolutions, true) ??
      (isRecord(publicProps?.resolution) ? publishedStrings(publicProps.resolution.enum, true) : undefined);
    const resolutions = rawResolutions
      ? {
          values: sortResolutions(rawResolutions.values),
          ...(rawResolutions.default ? { default: rawResolutions.default } : {}),
        }
      : undefined;

    const durations =
      publishedDurations(caps.durations) ??
      (isRecord(publicProps?.duration)
        ? publishedDurations({ values: publicProps.duration.enum, default: publicProps.duration.default })
        : undefined);

    const supportsAutoDuration = caps.supports_auto_duration === true;

    const serverAudio = parsePublishedAudio(caps.audio);
    const publicAudio = isRecord(publicProps?.generate_audio)
      ? parsePublishedAudio(publicProps.generate_audio)
      : undefined;
    const regAudio = registry.getVideoAudioFallback(patchedRaw.model);

    let audioMode: NormalizedVideoCapabilities['audioMode'] = 'none';
    let defaultAudioEnabled = false;
    if (serverAudio) {
      if (serverAudio.values.length === 1 && serverAudio.values[0] === true) {
        audioMode = 'always_on';
        defaultAudioEnabled = true;
      } else if (serverAudio.values.length >= 2) {
        audioMode = 'optional';
        defaultAudioEnabled = serverAudio.default ?? true;
      }
    } else if (publicAudio) {
      if (publicAudio.values.length === 1 && publicAudio.values[0] === true) {
        audioMode = 'always_on';
        defaultAudioEnabled = true;
      } else if (publicAudio.values.length >= 2) {
        audioMode = 'optional';
        defaultAudioEnabled = publicAudio.default ?? true;
      }
    } else if (regAudio === 'always_on') {
      audioMode = 'always_on';
      defaultAudioEnabled = true;
    } else if (regAudio === 'toggle_on') {
      audioMode = 'optional';
      defaultAudioEnabled = true;
    }

    const firstFrameFollowsInputRatio =
      typeof caps.first_frame_follows_input_ratio === 'boolean'
        ? caps.first_frame_follows_input_ratio
        : registry.isFirstFrameRatioModel(patchedRaw.model);

    const outFormatsRaw = Array.isArray(caps.supported_output_formats)
      ? caps.supported_output_formats.filter((v): v is string => typeof v === 'string')
      : isRecord(publicProps?.output_format) && Array.isArray(publicProps.output_format.enum)
        ? publicProps.output_format.enum.filter((v): v is string => typeof v === 'string')
        : undefined;
    const outputFormats = outFormatsRaw?.length
      ? {
          values: [...new Set(outFormatsRaw)],
          default: outFormatsRaw.includes('mp4') ? 'mp4' : outFormatsRaw[0],
        }
      : undefined;

    const supportsWatermark =
      typeof caps.supports_watermark === 'boolean'
        ? caps.supports_watermark
        : Boolean(publicProps?.watermark);
    const supportsReturnLastFrame =
      typeof caps.supports_return_last_frame === 'boolean'
        ? caps.supports_return_last_frame
        : Boolean(publicProps?.return_last_frame);

    const maxImages =
      typeof caps.max_input_images === 'number'
        ? caps.max_input_images
        : isRecord(publicProps?.images) && typeof publicProps.images.maxItems === 'number'
          ? publicProps.images.maxItems
          : 0;
    const maxVideos =
      typeof caps.max_input_videos === 'number'
        ? caps.max_input_videos
        : isRecord(publicProps?.videos) && typeof publicProps.videos.maxItems === 'number'
          ? publicProps.videos.maxItems
          : 0;
    const maxAudios =
      typeof caps.max_input_audios === 'number'
        ? caps.max_input_audios
        : isRecord(publicProps?.audios) && typeof publicProps.audios.maxItems === 'number'
          ? publicProps.audios.maxItems
          : 0;
    const maxTotalInputs = typeof caps.max_total_inputs === 'number' ? caps.max_total_inputs : undefined;
    const allowStandaloneLastFrame =
      typeof caps.allow_standalone_last_frame === 'boolean' ? caps.allow_standalone_last_frame : undefined;
    const promptOptional =
      typeof caps.prompt_optional === 'boolean'
        ? caps.prompt_optional
        : Array.isArray(publicInputSchema?.required)
          ? !publicInputSchema.required.includes('prompt')
          : false;

    const videoImageMimes = Array.isArray(caps.supported_input_image_mimes)
      ? caps.supported_input_image_mimes.filter((m): m is string => typeof m === 'string')
      : limits.allowed_mime_types;

    const omniRaw =
      isRecord(publicProps?.omni_reference_task_type) && Array.isArray(publicProps.omni_reference_task_type.enum)
        ? (publicProps.omni_reference_task_type.enum.filter(
            (v): v is OmniReferenceTaskType =>
              v === 'auto' || v === 'reference' || v === 'edit' || v === 'extend',
          ))
        : DEFAULT_OMNI_TASK_TYPES;

    video = {
      ...(rawRatios ? { ratios: rawRatios } : {}),
      ...(resolutions ? { resolutions } : {}),
      ...(durations ? { durations } : {}),
      supportsAutoDuration,
      audioMode,
      defaultAudioEnabled,
      firstFrameFollowsInputRatio,
      ...(outputFormats ? { outputFormats } : {}),
      supportsWatermark,
      supportsReturnLastFrame,
      omniReferenceTaskTypes: omniRaw.length ? omniRaw : DEFAULT_OMNI_TASK_TYPES,
      ...(typeof caps.concurrency_slot_ttl_seconds === 'number'
        ? { concurrencySlotTtlSeconds: caps.concurrency_slot_ttl_seconds }
        : {}),
      ...(typeof caps.max_concurrent_tasks === 'number'
        ? { maxConcurrentTasks: caps.max_concurrent_tasks }
        : {}),
    };

    inputs = {
      acceptsImages: maxImages > 0,
      maxImages,
      ...(maxImages > 0 ? { imageRoles: DEFAULT_VIDEO_IMAGE_ROLES } : {}),
      acceptsVideos: maxVideos > 0,
      maxVideos,
      acceptsAudios: maxAudios > 0,
      maxAudios,
      ...(maxTotalInputs !== undefined ? { maxTotalInputs } : {}),
      ...(allowStandaloneLastFrame !== undefined ? { allowStandaloneLastFrame } : {}),
      promptOptional,
      ...(limits.max_prompt_length !== undefined ? { maxPromptLength: limits.max_prompt_length } : {}),
      ...(videoImageMimes ? { allowedMimeTypes: [...videoImageMimes] } : {}),
      ...(limits.max_file_bytes !== undefined ? { maxFileBytes: limits.max_file_bytes } : {}),
    };
  } else if (kind === 'audio_speech' || kind === 'audio_music' || kind === 'audio_sound_effects') {
    const audioKind: NormalizedAudioCapabilities['audioKind'] =
      kind === 'audio_speech' ? 'speech' : kind === 'audio_music' ? 'music' : 'sfx';

    let voices: MediaSpeechVoice[] | undefined;
    if (audioKind === 'speech') {
      const curated = registry.getSpeechVoices(patchedRaw.model) ?? [];
      const curatedById = new Map(curated.map(v => [v.value, v]));
      const publicVoiceIds =
        isRecord(publicProps?.voice) && Array.isArray(publicProps.voice.enum)
          ? publicProps.voice.enum.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
          : [];
      if (curated.length || publicVoiceIds.length) {
        const merged: MediaSpeechVoice[] = [...curated];
        for (const id of publicVoiceIds) {
          if (!curatedById.has(id)) {
            merged.push({ value: id, label: id });
          }
        }
        voices = merged;
      }
    }

    let durationBounds: NormalizedAudioCapabilities['durationBounds'];
    if (audioKind === 'music') {
      const liveParamProps =
        isRecord(livePublicProps?.parameters) && isRecord(livePublicProps.parameters.properties)
          ? livePublicProps.parameters.properties
          : undefined;
      const liveMsSpec = isRecord(liveParamProps?.music_length_ms)
        ? liveParamProps.music_length_ms
        : isRecord(livePublicProps?.music_length_ms)
          ? livePublicProps.music_length_ms
          : undefined;
      const liveDurSpec = isRecord(liveParamProps?.duration)
        ? liveParamProps.duration
        : isRecord(livePublicProps?.duration)
          ? livePublicProps.duration
          : undefined;
      const paramProps = isRecord(publicProps?.parameters) && isRecord(publicProps.parameters.properties)
        ? publicProps.parameters.properties
        : undefined;
      const msSpec = isRecord(paramProps?.music_length_ms)
        ? paramProps.music_length_ms
        : isRecord(publicProps?.music_length_ms)
          ? publicProps.music_length_ms
          : undefined;
      const durSpec = isRecord(paramProps?.duration)
        ? paramProps.duration
        : isRecord(publicProps?.duration)
          ? publicProps.duration
          : undefined;
      const capDurationBounds = isRecord(caps.duration_bounds) ? caps.duration_bounds : undefined;
      const capMsSpec = isRecord(caps.music_length_ms) ? caps.music_length_ms : undefined;
      const capDurSpec = isRecord(caps.duration) ? caps.duration : undefined;

      const usesSecondsWire =
        !liveMsSpec && !msSpec && !capMsSpec && Boolean(liveDurSpec || durSpec || capDurSpec);

      if (usesSecondsWire) {
        const minSeconds =
          typeof capDurationBounds?.min_seconds === 'number'
            ? Math.max(1, Math.round(capDurationBounds.min_seconds))
            : typeof capDurSpec?.minimum === 'number'
              ? Math.max(1, Math.round(capDurSpec.minimum))
              : typeof liveDurSpec?.minimum === 'number'
                ? Math.max(1, Math.round(liveDurSpec.minimum))
                : typeof durSpec?.minimum === 'number'
                  ? Math.max(1, Math.round(durSpec.minimum))
                  : 1;
        const maxSeconds =
          typeof capDurationBounds?.max_seconds === 'number'
            ? Math.round(capDurationBounds.max_seconds)
            : typeof capDurSpec?.maximum === 'number'
              ? Math.round(capDurSpec.maximum)
              : typeof liveDurSpec?.maximum === 'number'
                ? Math.round(liveDurSpec.maximum)
                : typeof durSpec?.maximum === 'number'
                  ? Math.round(durSpec.maximum)
                  : 300;
        durationBounds = {
          minSeconds,
          maxSeconds,
          unit: 'seconds',
          step: 1,
        };
      } else {
        const maxMs =
          typeof capMsSpec?.maximum === 'number'
            ? capMsSpec.maximum
            : typeof capDurationBounds?.max_seconds === 'number'
              ? capDurationBounds.max_seconds * 1000
              : typeof msSpec?.maximum === 'number'
                ? msSpec.maximum
                : 300_000;
        const minSeconds =
          typeof capDurationBounds?.min_seconds === 'number'
            ? Math.max(1, Math.round(capDurationBounds.min_seconds))
            : typeof capMsSpec?.minimum === 'number'
              ? Math.max(1, Math.round(capMsSpec.minimum / 1000))
              : typeof liveMsSpec?.minimum === 'number'
                ? Math.max(1, Math.round(liveMsSpec.minimum / 1000))
                : registryOverride?.musicMinDurationSeconds !== undefined
                  ? registryOverride.musicMinDurationSeconds
                  : typeof msSpec?.minimum === 'number'
                    ? Math.max(1, Math.round(msSpec.minimum / 1000))
                    : 1;
        durationBounds = {
          minSeconds,
          maxSeconds: Math.round(maxMs / 1000),
          unit: 'ms',
          step: 1,
        };
      }
    } else if (audioKind === 'sfx') {
      const paramProps = isRecord(publicProps?.parameters) && isRecord(publicProps.parameters.properties)
        ? publicProps.parameters.properties
        : undefined;
      const durSpec = isRecord(paramProps?.duration_seconds)
        ? paramProps.duration_seconds
        : isRecord(publicProps?.duration_seconds)
          ? publicProps.duration_seconds
          : undefined;
      const capDurSpec = isRecord(caps.duration_seconds) ? caps.duration_seconds : undefined;
      const capDurationBounds = isRecord(caps.duration_bounds) ? caps.duration_bounds : undefined;

      const minSeconds =
        typeof capDurationBounds?.min_seconds === 'number' && Number.isFinite(capDurationBounds.min_seconds)
          ? capDurationBounds.min_seconds
          : typeof capDurSpec?.minimum === 'number' && Number.isFinite(capDurSpec.minimum)
            ? capDurSpec.minimum
            : typeof durSpec?.minimum === 'number' && Number.isFinite(durSpec.minimum)
              ? durSpec.minimum
              : 0.5;
      const maxSeconds =
        typeof capDurationBounds?.max_seconds === 'number' && Number.isFinite(capDurationBounds.max_seconds)
          ? capDurationBounds.max_seconds
          : typeof capDurSpec?.maximum === 'number' && Number.isFinite(capDurSpec.maximum)
            ? capDurSpec.maximum
            : typeof durSpec?.maximum === 'number' && Number.isFinite(durSpec.maximum)
              ? durSpec.maximum
              : 30;
      const step =
        typeof capDurSpec?.multipleOf === 'number' && capDurSpec.multipleOf > 0
          ? capDurSpec.multipleOf
          : typeof durSpec?.multipleOf === 'number' && durSpec.multipleOf > 0
            ? durSpec.multipleOf
            : 0.5;
      durationBounds = {
        minSeconds,
        maxSeconds,
        unit: 'seconds',
        step,
      };
    }

    audio = {
      audioKind,
      ...(voices ? { voices, defaultVoice: voices[0]?.value } : {}),
      ...(durationBounds ? { durationBounds } : {}),
    };

    inputs = {
      acceptsImages: false,
      maxImages: 0,
      acceptsVideos: false,
      maxVideos: 0,
      acceptsAudios: false,
      maxAudios: 0,
      promptOptional: false,
      ...(limits.max_prompt_length !== undefined ? { maxPromptLength: limits.max_prompt_length } : {}),
    };
  } else {
    // 3d_generations or world_generations
    const domain = kind === '3d_generations' ? '3d' : 'world';
    const fallback = registry.getSpatialFallback(patchedRaw.model);
    const pubOperations = Array.isArray(pubEntry?.operations)
      ? (pubEntry.operations as unknown[]).filter((op): op is string => typeof op === 'string')
      : isRecord(publicProps?.operation) && Array.isArray(publicProps.operation.enum)
        ? publicProps.operation.enum.filter((op): op is string => typeof op === 'string')
        : undefined;
    const operations = Array.isArray(patchedRaw.operations)
      ? patchedRaw.operations.filter((op): op is string => typeof op === 'string')
      : Array.isArray(caps.operations)
        ? caps.operations.filter((op): op is string => typeof op === 'string')
        : pubOperations?.length
          ? pubOperations
          : snapEntry?.operations
            ? [...snapEntry.operations]
            : fallback?.operations
              ? [...fallback.operations]
              : [];

    const liveParamSchema =
      (isRecord(caps.parameters_schema) ? caps.parameters_schema : undefined) ??
      (isRecord(patchedRaw.parameters_schema) ? patchedRaw.parameters_schema : undefined) ??
      (isRecord(pubEntry?.parameters_schema) ? (pubEntry.parameters_schema as Record<string, unknown>) : undefined) ??
      (isRecord(livePublicProps?.parameters) ? livePublicProps.parameters : undefined);
    const paramSchema =
      liveParamSchema ??
      (isRecord(snapEntry?.parametersSchema) ? snapEntry.parametersSchema : undefined) ??
      (isRecord(publicProps?.parameters) ? publicProps.parameters : undefined);
    resolvedSpatialParamSchema = paramSchema;
    const paramProps = isRecord(paramSchema?.properties) ? paramSchema.properties : undefined;

    const operationSchemas =
      (isRecord(caps.operation_schemas) ? (caps.operation_schemas as Record<string, Record<string, unknown>>) : undefined) ??
      (isRecord(patchedRaw.operation_schemas)
        ? (patchedRaw.operation_schemas as Record<string, Record<string, unknown>>)
        : undefined) ??
      (isRecord(pubEntry?.operation_schemas)
        ? (pubEntry.operation_schemas as Record<string, Record<string, unknown>>)
        : undefined) ??
      (isRecord(snapEntry?.operationSchemas)
        ? (snapEntry.operationSchemas as Record<string, Record<string, unknown>>)
        : undefined);

    const derivedScopes = deriveSpatialParamOperationScopes(
      paramProps,
      operationSchemas,
      registryOverride?.spatialParamOperationScopes,
    );

    const deriveMeshFaceOps = (faceKey: 'face_count' | 'face_limit'): string[] => {
      if (derivedScopes && Object.hasOwn(derivedScopes, faceKey) && derivedScopes[faceKey].length > 0) {
        return [...derivedScopes[faceKey]];
      }
      if (operations.length > 0) {
        const standardMatches = operations.filter(op => STANDARD_3D_BASE_OPS.includes(op));
        if (standardMatches.length > 0) return standardMatches;
      }
      return [...STANDARD_3D_BASE_OPS];
    };

    // Schema-first `meshFaceParam`: read `face_count`/`face_limit` from schema before falling back to registry.
    let meshFaceParam: NormalizedSpatialCapabilities['meshFaceParam'];
    if (paramProps && isRecord(paramProps.face_count)) {
      const fb = fallback?.meshFaceParam?.key === 'face_count' ? fallback.meshFaceParam : undefined;
      meshFaceParam = {
        key: 'face_count',
        min: typeof paramProps.face_count.minimum === 'number' ? paramProps.face_count.minimum : (fb?.min ?? 1000),
        max: typeof paramProps.face_count.maximum === 'number' ? paramProps.face_count.maximum : (fb?.max ?? 2_000_000),
        ...(typeof paramProps.face_count.default === 'number'
          ? { defaultValue: paramProps.face_count.default }
          : fb?.defaultValue !== undefined
            ? { defaultValue: fb.defaultValue }
            : {}),
        operations: deriveMeshFaceOps('face_count'),
      };
    } else if (paramProps && isRecord(paramProps.face_limit)) {
      const fb = fallback?.meshFaceParam?.key === 'face_limit' ? fallback.meshFaceParam : undefined;
      meshFaceParam = {
        key: 'face_limit',
        min: typeof paramProps.face_limit.minimum === 'number' ? paramProps.face_limit.minimum : (fb?.min ?? 1),
        max: typeof paramProps.face_limit.maximum === 'number' ? paramProps.face_limit.maximum : (fb?.max ?? 1_000_000),
        ...(typeof paramProps.face_limit.default === 'number'
          ? { defaultValue: paramProps.face_limit.default }
          : fb?.defaultValue !== undefined
            ? { defaultValue: fb.defaultValue }
            : {}),
        operations: deriveMeshFaceOps('face_limit'),
      };
    } else if (fallback?.meshFaceParam) {
      meshFaceParam = {
        ...fallback.meshFaceParam,
        operations: deriveMeshFaceOps(fallback.meshFaceParam.key),
      };
    }

    if (meshFaceParam) {
      const nextScopes: Record<string, readonly string[]> = { ...(derivedScopes ?? {}) };
      if (!Object.hasOwn(nextScopes, meshFaceParam.key)) {
        nextScopes[meshFaceParam.key] = meshFaceParam.operations;
      }
      resolvedSpatialOpScopes = nextScopes;
    } else {
      resolvedSpatialOpScopes = derivedScopes;
    }

    const resultFmtEnum =
      isRecord(paramProps?.result_format) && Array.isArray(paramProps.result_format.enum)
        ? paramProps.result_format.enum.filter((v): v is string => typeof v === 'string')
        : undefined;

    const operationSpecs = parseSpatialOperationSpecs(
      patchedRaw.model,
      operations,
      operationSchemas,
      registry,
      meshFaceParam?.operations,
    );

    spatial = {
      domain,
      operations,
      operationSpecs,
      ...(meshFaceParam ? { meshFaceParam } : {}),
      ...(resultFmtEnum?.length ? { outputFormats: resultFmtEnum } : {}),
    };

    const schemaMaxImages =
      typeof caps.max_input_images === 'number'
        ? caps.max_input_images
        : isRecord(publicProps?.image_asset_ids) && typeof publicProps.image_asset_ids.maxItems === 'number'
          ? publicProps.image_asset_ids.maxItems
          : undefined;
    const acceptsImages =
      schemaMaxImages !== undefined
        ? schemaMaxImages > 0
        : Boolean(publicProps?.image_asset_ids) ||
          operations.some(op => /image|multiview|images2|posed/i.test(op));
    const maxImages =
      schemaMaxImages !== undefined
        ? schemaMaxImages
        : acceptsImages
          ? (registryOverride?.spatialMaxInputImages ?? 4)
          : 0;

    inputs = {
      acceptsImages,
      maxImages,
      acceptsVideos: false,
      maxVideos: 0,
      acceptsAudios: false,
      maxAudios: 0,
      promptOptional: true,
      ...(limits.max_prompt_length !== undefined ? { maxPromptLength: limits.max_prompt_length } : {}),
      ...(limits.allowed_mime_types ? { allowedMimeTypes: [...limits.allowed_mime_types] } : {}),
      ...(limits.max_file_bytes !== undefined ? { maxFileBytes: limits.max_file_bytes } : {}),
    };
  }

  const displayName =
    (typeof patchedRaw.display_name === 'string' && patchedRaw.display_name.trim()) ||
    snapEntry?.displayName ||
    registry.getSpatialFallback(patchedRaw.model)?.displayName ||
    (typeof pubEntry?.name === 'string' && pubEntry.name.trim()) ||
    patchedRaw.model;

  const endpoints =
    pubEntry?.endpoints ??
    snapEntry?.endpoints ??
    defaultEndpointsForKind(kind, image?.supportsEdits, video?.supportsReturnLastFrame);

  const partialModel: Omit<NormalizedMediaModel, 'fields'> = {
    model: patchedRaw.model,
    kind,
    modality,
    displayName,
    enabled: patchedRaw.enabled !== false,
    ...(description ? { description } : {}),
    ...(llmDescription ? { llmDescription } : {}),
    recommendedCapabilities,
    endpoints,
    limits,
    ...(pricing ? { pricing } : {}),
    inputs,
    ...(image ? { image } : {}),
    ...(video ? { video } : {}),
    ...(audio ? { audio } : {}),
    ...(spatial ? { spatial } : {}),
    sources: {
      authenticated: options.authenticated ?? false,
      publicCatalog: Boolean(pubEntry),
      snapshot: Boolean(snapEntry),
      registry: registryActive,
    },
    raw: patchedRaw,
  };

  const fields = buildModelFields(
    partialModel,
    publicInputSchema,
    snapEntry,
    registry,
    {},
    resolvedSpatialParamSchema,
    resolvedSpatialOpScopes,
  );
  const normalized: NormalizedMediaModel = {
    ...partialModel,
    fields,
  };
  normalizedModelRegistries.set(normalized, registry);
  return normalized;
}

function buildModelFields(
  model: Omit<NormalizedMediaModel, 'fields'>,
  publicInputSchema: Record<string, unknown> | undefined,
  snapEntry: AmrSnapshotModel | undefined,
  registry: MediaRegistry,
  options: GetModelFieldsOptions,
  resolvedSpatialParamSchema?: Record<string, unknown>,
  resolvedSpatialOpScopes?: Readonly<Record<string, readonly string[]>>,
): MediaParameterField[] {
  const mode = options.mode ?? 'generate';
  const includeAssetFields = options.includeAssetFields ?? true;
  const fields: MediaParameterField[] = [];
  let order = 0;

  if (model.kind === 'image' && model.image) {
    const img = model.image;
    const opName = mode === 'edit' ? 'image_edits' : 'image_generations';
    const profileEnv =
      mode === 'edit'
        ? (img.profiles?.edits ?? img.profiles?.generations)
        : (img.profiles?.generations ?? img.profiles?.edits);
    const hasMultiRatio = Boolean(
      profileEnv && new Set(profileEnv.profiles.map(p => p.aspect_ratio)).size > 1,
    );
    const suppressSize = Boolean(
      getRegistryModelFallbackOverride(registry, model.model)?.suppressImageSizeWithoutProfiles,
    );

    if (profileEnv && hasMultiRatio) {
      const ratios = [...new Set(profileEnv.profiles.map(p => p.aspect_ratio))];
      const resolutions = [...new Set(profileEnv.profiles.map(p => p.resolution))];
      fields.push({
        key: 'aspect_ratio',
        standardKey: 'aspectRatio',
        tier: 'primary',
        location: 'top_level',
        label: 'Aspect ratio',
        type: 'enum',
        required: false,
        ...(profileEnv.default?.aspect_ratio ? { default: profileEnv.default.aspect_ratio } : {}),
        choices: ratios.map(r => ({ value: r, label: r })),
        presentation: 'ratio',
        uiOrder: order++,
      });
      fields.push({
        key: 'resolution',
        standardKey: 'resolution',
        tier: 'primary',
        location: 'top_level',
        label: 'Resolution',
        type: 'enum',
        required: false,
        ...(profileEnv.default?.resolution ? { default: profileEnv.default.resolution } : {}),
        choices: resolutions.map(r => ({ value: r, label: formatResolutionLabel(r) })),
        uiOrder: order++,
      });
    } else if (img.sizes && !suppressSize) {
      const isResTiers = img.sizes.values.every(v => /^\d+(?:\.\d+)?K$/i.test(v));
      fields.push({
        key: 'size',
        standardKey: 'size',
        tier: 'primary',
        location: 'top_level',
        label: isResTiers ? 'Resolution' : 'Image size',
        type: 'enum',
        required: false,
        ...(img.sizes.default ? { default: img.sizes.default } : {}),
        choices: img.sizes.values.map(v => ({ value: v, label: formatResolutionLabel(v) })),
        uiOrder: order++,
      });
    } else if (profileEnv) {
      const ratios = [...new Set(profileEnv.profiles.map(p => p.aspect_ratio))];
      const resolutions = [...new Set(profileEnv.profiles.map(p => p.resolution))];
      fields.push({
        key: 'aspect_ratio',
        standardKey: 'aspectRatio',
        tier: 'primary',
        location: 'top_level',
        label: 'Aspect ratio',
        type: 'enum',
        required: false,
        ...(profileEnv.default?.aspect_ratio ? { default: profileEnv.default.aspect_ratio } : {}),
        choices: ratios.map(r => ({ value: r, label: r })),
        presentation: 'ratio',
        uiOrder: order++,
      });
      fields.push({
        key: 'resolution',
        standardKey: 'resolution',
        tier: 'primary',
        location: 'top_level',
        label: 'Resolution',
        type: 'enum',
        required: false,
        ...(profileEnv.default?.resolution ? { default: profileEnv.default.resolution } : {}),
        choices: resolutions.map(r => ({ value: r, label: formatResolutionLabel(r) })),
        uiOrder: order++,
      });
    }

    if (img.quality) {
      fields.push({
        key: 'quality',
        standardKey: 'quality',
        tier: 'primary',
        location: 'top_level',
        label: 'Quality',
        type: 'enum',
        required: false,
        ...(img.quality.default ? { default: img.quality.default } : {}),
        choices: img.quality.values.map(v => ({ value: v, label: v })),
        uiOrder: order++,
      });
    }

    for (const [key, spec] of Object.entries(img.nativeParameters)) {
      if (spec.operations?.length && !spec.operations.includes(opName)) continue;
      if (spec.type === 'asset' && !includeAssetFields) continue;
      const standardKey = mapWireKeyToStandard(key);
      const tier = classifyParameterTier('image', key, standardKey);
      const choices = spec.values?.length
        ? spec.values.map(v => ({ value: v, label: v === 'transparent' ? 'Transparent' : v }))
        : undefined;
      fields.push({
        key,
        ...(standardKey ? { standardKey } : {}),
        tier,
        location: 'top_level',
        label: humanizeParameterKey(key),
        type: spec.type,
        required: false,
        ...(spec.default !== undefined ? { default: spec.default } : {}),
        ...(choices ? { choices } : {}),
        ...(spec.min !== undefined ? { min: spec.min } : {}),
        ...(spec.max !== undefined ? { max: spec.max } : {}),
        ...(spec.type === 'integer' ? { step: 1 } : {}),
        ...(key === 'n' ? { presentation: 'count' as const } : {}),
        ...(spec.operations ? { operations: spec.operations } : {}),
        ...(spec.requires_format ? { requiresFormat: spec.requires_format } : {}),
        ...(spec.disallowed_formats_when ? { disallowedFormatsWhen: spec.disallowed_formats_when } : {}),
        ...(spec.required_input_mime_types_when
          ? { requiredInputMimeTypesWhen: spec.required_input_mime_types_when }
          : {}),
        uiOrder: order++,
      });
    }
  } else if (model.kind === 'video' && model.video) {
    const vid = model.video;
    if (vid.ratios) {
      fields.push({
        key: 'ratio',
        standardKey: 'aspectRatio',
        tier: 'primary',
        location: 'top_level',
        label: 'Aspect ratio',
        type: 'enum',
        required: false,
        ...(vid.ratios.default ? { default: vid.ratios.default } : {}),
        choices: vid.ratios.values.map(v => ({ value: v, label: v })),
        presentation: 'ratio',
        uiOrder: order++,
      });
    }
    if (vid.resolutions) {
      fields.push({
        key: 'resolution',
        standardKey: 'resolution',
        tier: 'primary',
        location: 'top_level',
        label: 'Resolution',
        type: 'enum',
        required: false,
        ...(vid.resolutions.default ? { default: vid.resolutions.default } : {}),
        choices: vid.resolutions.values.map(v => ({ value: v, label: v })),
        uiOrder: order++,
      });
    }
    if (vid.durations) {
      fields.push({
        key: 'duration',
        standardKey: 'duration',
        tier: 'primary',
        location: 'top_level',
        label: 'Duration (seconds)',
        type: vid.durations.contiguous ? 'integer' : 'enum',
        required: false,
        ...(vid.durations.default !== undefined ? { default: vid.durations.default } : {}),
        ...(vid.durations.contiguous
          ? { min: vid.durations.min, max: vid.durations.max, step: 1 }
          : { choices: vid.durations.values.map(v => ({ value: v, label: `${v}s` })) }),
        uiOrder: order++,
      });
    }
    if (vid.audioMode === 'optional') {
      fields.push({
        key: 'generate_audio',
        standardKey: 'generateAudio',
        tier: 'primary',
        location: 'top_level',
        label: 'Generate audio',
        type: 'boolean',
        required: false,
        default: vid.defaultAudioEnabled,
        uiOrder: order++,
      });
    }
    if (vid.outputFormats) {
      fields.push({
        key: 'output_format',
        standardKey: 'outputFormat',
        tier: 'advanced',
        location: 'top_level',
        label: 'Output format',
        type: 'enum',
        required: false,
        ...(vid.outputFormats.default ? { default: vid.outputFormats.default } : {}),
        choices: vid.outputFormats.values.map(v => ({ value: v, label: v })),
        uiOrder: order++,
      });
    }
    if (vid.supportsWatermark) {
      fields.push({
        key: 'watermark',
        standardKey: 'watermark',
        tier: 'advanced',
        location: 'top_level',
        label: 'Watermark',
        type: 'boolean',
        required: false,
        default: false,
        uiOrder: order++,
      });
    }
    if (vid.supportsReturnLastFrame) {
      fields.push({
        key: 'return_last_frame',
        standardKey: 'returnLastFrame',
        tier: 'advanced',
        location: 'top_level',
        label: 'Return last frame',
        type: 'boolean',
        required: false,
        default: false,
        uiOrder: order++,
      });
    }
    if (model.inputs.maxImages > 1 || model.inputs.maxVideos > 0 || model.inputs.maxAudios > 0) {
      fields.push({
        key: 'omni_reference_task_type',
        tier: 'advanced',
        location: 'top_level',
        label: 'Reference task type',
        type: 'enum',
        required: false,
        default: 'auto',
        choices: vid.omniReferenceTaskTypes.map(v => ({ value: v, label: v })),
        uiOrder: order++,
      });
    }
    const videoPublicProps = isRecord(publicInputSchema?.properties) ? publicInputSchema.properties : undefined;
    if (videoPublicProps) {
      const extraTopLevel = extractSchemaPropertyFields(
        videoPublicProps,
        Array.isArray(publicInputSchema?.required)
          ? publicInputSchema.required.filter((r): r is string => typeof r === 'string')
          : [],
        'video',
        'top_level',
        VIDEO_HANDLED_PUBLIC_KEYS,
        order,
      );
      fields.push(...extraTopLevel);
      order += extraTopLevel.length;
      if (isRecord(videoPublicProps.parameters) && isRecord(videoPublicProps.parameters.properties)) {
        const paramReq = Array.isArray(videoPublicProps.parameters.required)
          ? videoPublicProps.parameters.required.filter((r): r is string => typeof r === 'string')
          : [];
        const extraNested = extractSchemaPropertyFields(
          videoPublicProps.parameters.properties,
          paramReq,
          'video',
          'parameters',
          VIDEO_HANDLED_PUBLIC_KEYS,
          order,
        );
        fields.push(...extraNested);
        order += extraNested.length;
      }
    }
  } else if (model.audio) {
    const aud = model.audio;
    const publicProps = isRecord(publicInputSchema?.properties) ? publicInputSchema.properties : undefined;
    const paramSchema = isRecord(publicProps?.parameters) ? publicProps.parameters : undefined;
    const paramProps = isRecord(paramSchema?.properties) ? paramSchema.properties : undefined;
    const paramReq = Array.isArray(paramSchema?.required)
      ? paramSchema.required.filter((r): r is string => typeof r === 'string')
      : [];

    if (aud.audioKind === 'speech') {
      if (aud.voices?.length) {
        fields.push({
          key: 'voice',
          standardKey: 'voice',
          tier: 'primary',
          location: 'top_level',
          label: 'Speech voice',
          type: 'enum',
          required: true,
          default: aud.voices[0].value,
          choices: aud.voices.map(v => ({
            value: v.value,
            label: v.label,
            ...(v.previewUrl ? { previewUrl: v.previewUrl } : {}),
          })),
          allowCustom: true,
          uiOrder: order++,
        });
      } else {
        fields.push({
          key: 'voice',
          standardKey: 'voice',
          tier: 'primary',
          location: 'top_level',
          label: 'Voice ID',
          type: 'string',
          required: true,
          uiOrder: order++,
        });
      }
      if (paramProps) {
        const extra = extractSchemaPropertyFields(
          paramProps,
          paramReq,
          'audio',
          'parameters',
          new Set(['text']),
          order,
        );
        fields.push(...extra);
        order += extra.length;
      }
    } else if (aud.audioKind === 'music') {
      const bounds = aud.durationBounds ?? { minSeconds: 1, maxSeconds: 300, unit: 'ms' as const, step: 1 };
      const wireNote = bounds.unit === 'seconds' ? 'sent as integer seconds duration on wire' : 'mapped to music_length_ms on wire';
      fields.push({
        key: 'duration',
        standardKey: 'duration',
        tier: 'primary',
        location: 'parameters',
        label: 'Duration (seconds)',
        type: 'integer',
        required: false,
        min: bounds.minSeconds,
        max: bounds.maxSeconds,
        step: 1,
        description: `Music length in whole seconds (${bounds.minSeconds}–${bounds.maxSeconds}s; ${wireNote}).`,
        uiOrder: order++,
      });
      if (paramProps) {
        const extra = extractSchemaPropertyFields(
          paramProps,
          paramReq,
          'audio',
          'parameters',
          new Set(['prompt', 'duration']),
          order,
        ).map(field =>
          field.key === 'music_length_ms'
            ? {
                ...field,
                tier: 'advanced' as const,
                min: bounds.minSeconds * 1000,
                max: bounds.maxSeconds * 1000,
              }
            : field,
        );
        fields.push(...extra);
        order += extra.length;
      }
    } else {
      // sound effects — schema-first bounds/defaults with safe fallback to 0.5..30s
      const durSpec = isRecord(paramProps?.duration_seconds)
        ? paramProps.duration_seconds
        : isRecord(publicProps?.duration_seconds)
          ? publicProps.duration_seconds
          : undefined;
      const loopSpec = isRecord(paramProps?.loop)
        ? paramProps.loop
        : isRecord(publicProps?.loop)
          ? publicProps.loop
          : undefined;
      const influenceSpec = isRecord(paramProps?.prompt_influence)
        ? paramProps.prompt_influence
        : isRecord(publicProps?.prompt_influence)
          ? publicProps.prompt_influence
          : undefined;

      const sfxMin =
        typeof durSpec?.minimum === 'number' && Number.isFinite(durSpec.minimum)
          ? durSpec.minimum
          : (aud.durationBounds?.minSeconds ?? 0.5);
      const sfxMax =
        typeof durSpec?.maximum === 'number' && Number.isFinite(durSpec.maximum)
          ? durSpec.maximum
          : (aud.durationBounds?.maxSeconds ?? 30);
      const sfxStep =
        typeof durSpec?.multipleOf === 'number' && durSpec.multipleOf > 0
          ? durSpec.multipleOf
          : (aud.durationBounds?.step ?? 0.5);
      const sfxDefault =
        typeof durSpec?.default === 'number' && Number.isFinite(durSpec.default)
          ? durSpec.default
          : undefined;
      const sfxDescription =
        typeof durSpec?.description === 'string' && durSpec.description.trim()
          ? durSpec.description.trim()
          : undefined;

      fields.push({
        key: 'duration_seconds',
        standardKey: 'duration',
        tier: 'primary',
        location: 'parameters',
        label: 'Duration (seconds)',
        type: 'number',
        required: paramReq.includes('duration_seconds'),
        ...(sfxDefault !== undefined ? { default: sfxDefault } : {}),
        min: sfxMin,
        max: sfxMax,
        step: sfxStep,
        ...(sfxDescription ? { description: sfxDescription } : {}),
        uiOrder: order++,
      });
      fields.push({
        key: 'loop',
        standardKey: 'loop',
        tier: 'primary',
        location: 'parameters',
        label: 'Seamless loop',
        type: 'boolean',
        required: paramReq.includes('loop'),
        default: typeof loopSpec?.default === 'boolean' ? loopSpec.default : false,
        uiOrder: order++,
      });
      fields.push({
        key: 'prompt_influence',
        tier: 'advanced',
        location: 'parameters',
        label: 'Prompt influence',
        type: 'number',
        required: paramReq.includes('prompt_influence'),
        default:
          typeof influenceSpec?.default === 'number' && Number.isFinite(influenceSpec.default)
            ? influenceSpec.default
            : 0.3,
        min:
          typeof influenceSpec?.minimum === 'number' && Number.isFinite(influenceSpec.minimum)
            ? influenceSpec.minimum
            : 0,
        max:
          typeof influenceSpec?.maximum === 'number' && Number.isFinite(influenceSpec.maximum)
            ? influenceSpec.maximum
            : 1,
        step:
          typeof influenceSpec?.multipleOf === 'number' && influenceSpec.multipleOf > 0
            ? influenceSpec.multipleOf
            : 0.05,
        uiOrder: order++,
      });
      if (paramProps) {
        const extra = extractSchemaPropertyFields(
          paramProps,
          paramReq,
          'audio',
          'parameters',
          new Set(['text', 'duration_seconds', 'loop', 'prompt_influence']),
          order,
        );
        fields.push(...extra);
        order += extra.length;
      }
    }
  } else if (model.spatial) {
    const publicProps = isRecord(publicInputSchema?.properties) ? publicInputSchema.properties : undefined;
    const paramSchema =
      resolvedSpatialParamSchema ??
      (isRecord(snapEntry?.parametersSchema) ? snapEntry.parametersSchema : undefined) ??
      (isRecord(publicProps?.parameters) ? publicProps.parameters : undefined);
    const paramProps = isRecord(paramSchema?.properties) ? paramSchema.properties : undefined;
    const paramReq = Array.isArray(paramSchema?.required)
      ? paramSchema.required.filter((r): r is string => typeof r === 'string')
      : [];
    const opScopes =
      resolvedSpatialOpScopes ?? getRegistryModelFallbackOverride(registry, model.model)?.spatialParamOperationScopes;

    if (paramProps) {
      const extracted = extractSchemaPropertyFields(
        paramProps,
        paramReq,
        model.modality,
        'parameters',
        new Set(),
        order,
        opScopes,
      );
      fields.push(...extracted);
      order += extracted.length;
    } else {
      const regParams = registry.getSpatialFallback(model.model)?.parameters;
      if (regParams?.length) {
        for (const p of regParams) {
          const standardKey = mapWireKeyToStandard(p.key);
          const type = p.enum?.length
            ? 'enum'
            : p.type === 'integer' || p.type === 'number' || p.type === 'boolean'
              ? p.type
              : 'string';
          fields.push({
            key: p.key,
            ...(standardKey ? { standardKey } : {}),
            tier: classifyParameterTier(model.modality, p.key, standardKey),
            location: 'parameters',
            label: humanizeParameterKey(p.key),
            type,
            required: p.required === true,
            ...(p.default !== undefined ? { default: p.default } : {}),
            ...(p.enum?.length ? { choices: p.enum.map(v => ({ value: v, label: String(v) })) } : {}),
            ...(p.min !== undefined ? { min: p.min } : {}),
            ...(p.max !== undefined ? { max: p.max } : {}),
            ...(p.description ? { description: p.description } : {}),
            ...(opScopes?.[p.key] ? { operations: opScopes[p.key] } : {}),
            uiOrder: order++,
          });
        }
      }
    }
  }

  // Filter by operation, tier, and optional spatial format restriction
  const allowedSpatialSet = options.allowedSpatialFormats?.length
    ? new Set(options.allowedSpatialFormats.map(f => f.toUpperCase()))
    : undefined;

  return fields
    .filter(field => {
      if (options.tier && options.tier !== 'all' && field.tier !== options.tier) return false;
      if (options.operation && field.operations?.length && !field.operations.includes(options.operation)) {
        return false;
      }
      return true;
    })
    .map(field => {
      if (
        allowedSpatialSet &&
        model.modality === '3d' &&
        (field.key === 'result_format' || field.key === 'format' || field.key === 'out_format') &&
        field.choices?.length
      ) {
        const filtered = field.choices.filter(c => allowedSpatialSet.has(String(c.value).toUpperCase()));
        if (filtered.length > 0) {
          return {
            ...field,
            choices: filtered,
            ...(field.default !== undefined &&
            !filtered.some(c => String(c.value).toUpperCase() === String(field.default).toUpperCase())
              ? { default: filtered[0].value }
              : {}),
          };
        }
      }
      return field;
    });
}

function filterAndRestrictFields(
  fields: readonly MediaParameterField[],
  modality: MediaModality,
  options: GetModelFieldsOptions,
): MediaParameterField[] {
  const allowedSpatialSet = options.allowedSpatialFormats?.length
    ? new Set(options.allowedSpatialFormats.map(f => f.toUpperCase()))
    : undefined;
  const includeAssetFields = options.includeAssetFields ?? true;

  return fields
    .filter(field => {
      if (field.type === 'asset' && !includeAssetFields) return false;
      if (options.tier && options.tier !== 'all' && field.tier !== options.tier) return false;
      if (options.operation && field.operations?.length && !field.operations.includes(options.operation)) {
        return false;
      }
      return true;
    })
    .map(field => {
      if (
        allowedSpatialSet &&
        modality === '3d' &&
        (field.key === 'result_format' || field.key === 'format' || field.key === 'out_format') &&
        field.choices?.length
      ) {
        const filtered = field.choices.filter(c => allowedSpatialSet.has(String(c.value).toUpperCase()));
        if (filtered.length > 0) {
          return {
            ...field,
            choices: filtered,
            ...(field.default !== undefined &&
            !filtered.some(c => String(c.value).toUpperCase() === String(field.default).toUpperCase())
              ? { default: filtered[0].value }
              : {}),
          };
        }
      }
      return field;
    });
}

/**
 * Return ordered, mode/operation/tier-filtered parameter fields for UI forms or Agent/MCP tool discovery.
 * Works identically for baked-in snapshot models, live newly-added AMR models, and custom registry overrides.
 */
export function getModelFields(
  model: NormalizedMediaModel,
  options: GetModelFieldsOptions = {},
): MediaParameterField[] {
  if (model.modality === 'image') {
    const resolvedRegistry =
      options.registry === false
        ? emptyMediaRegistry
        : options.registry !== undefined
          ? options.registry
          : normalizedModelRegistries.get(model) ??
            (model.sources.registry ? defaultAmrRegistry : emptyMediaRegistry);
    const built = buildModelFields(model, undefined, undefined, resolvedRegistry, options);
    return filterAndRestrictFields(built, model.modality, options);
  }
  return filterAndRestrictFields(model.fields, model.modality, options);
}

/**
 * Normalize an array of raw AMR catalog rows into `NormalizedMediaModel[]`.
 */
export function normalizeCatalog(
  rawModels: readonly MediaCatalogModel[],
  options: {
    readonly publicByModel?: ReadonlyMap<string, PublicCatalogModel>;
    readonly snapshot?: AmrPublicCatalogSnapshot;
    readonly registry?: MediaRegistry | false;
    readonly authenticated?: boolean;
  } = {},
): NormalizedMediaModel[] {
  return rawModels.map(raw =>
    normalizeMediaModel(raw, {
      publicModel: options.publicByModel?.get(raw.model),
      snapshot: options.snapshot,
      registry: options.registry,
      authenticated: options.authenticated,
    }),
  );
}

/**
 * Describe any known AMR model purely from the baked-in synced snapshot + registry (zero network).
 */
export function describeKnownModel(
  modelId: string,
  options: {
    readonly snapshot?: AmrPublicCatalogSnapshot;
    readonly registry?: MediaRegistry | false;
  } = {},
): NormalizedMediaModel | undefined {
  const snapshot = options.snapshot ?? getAmrPublicCatalogSnapshot();
  if (!Object.hasOwn(snapshot.models, modelId)) return undefined;
  const entry = snapshot.models[modelId];
  const raw: MediaCatalogModel = {
    model: entry.model,
    kind: entry.kind,
    ...(entry.displayName ? { display_name: entry.displayName } : {}),
    enabled: true,
    ...(entry.description ? { description: entry.description } : {}),
    ...(entry.llmDescription ? { llm_description: entry.llmDescription } : {}),
    ...(entry.recommendedCapabilities ? { recommended_capabilities: entry.recommendedCapabilities } : {}),
    ...(entry.limits ? { limits: entry.limits } : {}),
    ...(entry.operations ? { operations: entry.operations } : {}),
    capabilities: entry.imageCapabilities ? { ...entry.imageCapabilities } : {},
  };
  return normalizeMediaModel(raw, {
    snapshot,
    registry: options.registry,
    authenticated: false,
  });
}

/**
 * List all known AMR models from the baked-in synced snapshot (zero network).
 */
export function listKnownModels(
  options: {
    readonly kind?: MediaModelKind | readonly MediaModelKind[];
    readonly modality?: MediaModality | readonly MediaModality[];
    readonly includeUpcoming?: boolean;
    readonly snapshot?: AmrPublicCatalogSnapshot;
    readonly registry?: MediaRegistry | false;
  } = {},
): NormalizedMediaModel[] {
  const snapshot = options.snapshot ?? getAmrPublicCatalogSnapshot();
  const kindFilter = options.kind
    ? new Set(Array.isArray(options.kind) ? options.kind : [options.kind])
    : undefined;
  const modFilter = options.modality
    ? new Set(Array.isArray(options.modality) ? options.modality : [options.modality])
    : undefined;
  const out: NormalizedMediaModel[] = [];
  for (const entry of Object.values(snapshot.models)) {
    if (options.includeUpcoming === false && entry.status === 'upcoming') continue;
    if (kindFilter && !kindFilter.has(entry.kind)) continue;
    const mod = modalityForKind(entry.kind);
    if (modFilter && !modFilter.has(mod)) continue;
    const normalized = describeKnownModel(entry.model, { snapshot, registry: options.registry });
    if (normalized) out.push(normalized);
  }
  return out;
}

/**
 * Return the exact resolutions compatible with `aspectRatio` for an image model publishing output profiles.
 */
export function compatibleImageResolutions(
  model: NormalizedMediaModel,
  aspectRatio: string,
  mode: 'generate' | 'edit' = 'generate',
): string[] | undefined {
  if (model.modality !== 'image' || !model.image?.profiles || !aspectRatio.trim()) return undefined;
  const envelope =
    mode === 'edit'
      ? (model.image.profiles.edits ?? model.image.profiles.generations)
      : (model.image.profiles.generations ?? model.image.profiles.edits);
  if (!envelope) return undefined;
  return [...new Set(envelope.profiles.filter(p => p.aspect_ratio === aspectRatio).map(p => p.resolution))];
}

const COMPACT_DEFAULT_CHOICES_CAP = 12;
const COMPACT_DEFAULT_MAX_GROUPS = 4;
const COMPACT_DEFAULT_MAX_RATIOS_PER_GROUP = 8;
const COMPACT_DEFAULT_MAX_RESOLUTIONS_PER_GROUP = 6;

/**
 * Compact, bounded grouping of asymmetric `aspect_ratio -> valid resolutions` for LLM/MCP discovery.
 * Returns `undefined` for symmetric/uniform models.
 */
export function compactImageProfileConstraints(
  model: NormalizedMediaModel,
  mode: 'generate' | 'edit' = 'generate',
  options?: { maxGroups?: number; maxRatiosPerGroup?: number; maxResolutionsPerGroup?: number },
): { groups: CompactImageResolutionGroup[]; groupsTotal: number } | undefined {
  if (model.modality !== 'image' || !model.image?.profiles) return undefined;
  const envelope =
    mode === 'edit'
      ? (model.image.profiles.edits ?? model.image.profiles.generations)
      : (model.image.profiles.generations ?? model.image.profiles.edits);
  if (!envelope?.profiles.length) return undefined;

  const byRatio = new Map<string, Set<string>>();
  const allResolutions = new Set<string>();
  for (const profile of envelope.profiles) {
    allResolutions.add(profile.resolution);
    const set = byRatio.get(profile.aspect_ratio) ?? new Set<string>();
    set.add(profile.resolution);
    byRatio.set(profile.aspect_ratio, set);
  }
  if (allResolutions.size <= 1) return undefined;
  const asymmetric = [...byRatio.values()].some(set => set.size !== allResolutions.size);
  if (!asymmetric) return undefined;

  const grouped = new Map<string, { resolutions: string[]; aspectRatios: string[] }>();
  for (const [ratio, resSet] of byRatio.entries()) {
    const resolutions = [...resSet].sort((a, b) => a.localeCompare(b));
    const key = resolutions.join('|');
    const bucket = grouped.get(key) ?? { resolutions, aspectRatios: [] };
    bucket.aspectRatios.push(ratio);
    grouped.set(key, bucket);
  }

  const maxGroups = options?.maxGroups ?? COMPACT_DEFAULT_MAX_GROUPS;
  const maxRatiosPerGroup = options?.maxRatiosPerGroup ?? COMPACT_DEFAULT_MAX_RATIOS_PER_GROUP;
  const maxResolutionsPerGroup = options?.maxResolutionsPerGroup ?? COMPACT_DEFAULT_MAX_RESOLUTIONS_PER_GROUP;
  const allGroups: CompactImageResolutionGroup[] = [...grouped.values()].map(bucket => ({
    resolutions: bucket.resolutions.slice(0, maxResolutionsPerGroup),
    ...(bucket.resolutions.length > maxResolutionsPerGroup
      ? { resolutionsTotal: bucket.resolutions.length }
      : {}),
    aspectRatios: bucket.aspectRatios.slice(0, maxRatiosPerGroup),
    ...(bucket.aspectRatios.length > maxRatiosPerGroup
      ? { aspectRatiosTotal: bucket.aspectRatios.length }
      : {}),
  }));
  return {
    groups: allGroups.slice(0, maxGroups),
    groupsTotal: allGroups.length,
  };
}

function toCompactFields(
  fields: readonly MediaParameterField[],
  maxChoices: number,
): CompactModelParameterField[] {
  return fields.map(field => {
    const entry: {
      key: string;
      standardKey?: string;
      tier: MediaParameterField['tier'];
      type: MediaParameterField['type'];
      default?: string | number | boolean;
      min?: number;
      max?: number;
      choices?: (string | number | boolean)[];
      choicesTotal?: number;
      requires?: Record<string, Record<string, string | number | boolean>>;
    } = {
      key: field.key,
      ...(field.standardKey ? { standardKey: field.standardKey } : {}),
      tier: field.tier,
      type: field.type,
    };
    if (field.default !== undefined) entry.default = field.default;
    if (field.min !== undefined) entry.min = field.min;
    if (field.max !== undefined) entry.max = field.max;
    if (field.choices?.length) {
      const sliced = field.choices.slice(0, maxChoices);
      entry.choices = sliced.map(c => c.value);
      if (field.choices.length > maxChoices) entry.choicesTotal = field.choices.length;
      const reqMap: Record<string, Record<string, string | number | boolean>> = {};
      for (const c of sliced) {
        if (c.requires && Object.keys(c.requires).length > 0) {
          reqMap[String(c.value)] = { ...c.requires };
        }
      }
      if (Object.keys(reqMap).length > 0) entry.requires = reqMap;
    }
    return entry;
  });
}

/**
 * Compact, token-efficient parameter summary for Agent / MCP tool discovery (`media_use`, `capability_discover`).
 */
export function compactModelParameterSummary(
  model: NormalizedMediaModel,
  options: GetModelFieldsOptions & {
    readonly includeEditDiff?: boolean;
    readonly maxChoices?: number;
    readonly maxGroups?: number;
    readonly maxRatiosPerGroup?: number;
    readonly maxResolutionsPerGroup?: number;
  } = {},
): CompactModelParameterSummary | undefined {
  const mode = options.mode ?? 'generate';
  const fields = getModelFields(model, options);
  if (!fields.length) return undefined;

  const maxChoices = options.maxChoices ?? COMPACT_DEFAULT_CHOICES_CAP;
  const compactFields = toCompactFields(fields, maxChoices);
  const constraintOpts = {
    maxGroups: options.maxGroups ?? COMPACT_DEFAULT_MAX_GROUPS,
    maxRatiosPerGroup: options.maxRatiosPerGroup ?? COMPACT_DEFAULT_MAX_RATIOS_PER_GROUP,
    maxResolutionsPerGroup: options.maxResolutionsPerGroup ?? COMPACT_DEFAULT_MAX_RESOLUTIONS_PER_GROUP,
  };
  const primaryConstraints = compactImageProfileConstraints(model, mode, constraintOpts);

  let editFields: CompactModelParameterField[] | undefined;
  let editResolutionGroups: readonly CompactImageResolutionGroup[] | undefined;
  if (model.modality === 'image' && mode === 'generate' && options.includeEditDiff) {
    const editBuilt = getModelFields(model, { ...options, mode: 'edit' });
    const candidate = toCompactFields(editBuilt, maxChoices);
    if (JSON.stringify(candidate) !== JSON.stringify(compactFields)) {
      editFields = candidate;
    }
    const editConstraints = compactImageProfileConstraints(model, 'edit', constraintOpts);
    if (
      editConstraints &&
      JSON.stringify(editConstraints.groups) !== JSON.stringify(primaryConstraints?.groups ?? [])
    ) {
      editResolutionGroups = editConstraints.groups;
    } else if (!editConstraints && primaryConstraints && model.image?.profiles?.edits) {
      editResolutionGroups = [];
    }
  }

  return {
    model: model.model,
    modality: model.modality,
    operation: options.operation ?? mode,
    fields: compactFields,
    ...(primaryConstraints ? { resolutionGroups: primaryConstraints.groups } : {}),
    ...(primaryConstraints && primaryConstraints.groupsTotal > primaryConstraints.groups.length
      ? { resolutionGroupsTotal: primaryConstraints.groupsTotal }
      : {}),
    ...(editFields ? { editFields } : {}),
    ...(editResolutionGroups ? { editResolutionGroups } : {}),
  };
}

// ── Opt-in Parameter Preparation & Structured Validation ─────────────────────

function imageProfileEnvelopeFor(
  model: NormalizedMediaModel,
  isEdit: boolean,
  exactOperationOnly = false,
): OutputProfileEnvelope | undefined {
  if (!model.image?.profiles) return undefined;
  if (exactOperationOnly) {
    return isEdit ? model.image.profiles.edits : model.image.profiles.generations;
  }
  return isEdit
    ? (model.image.profiles.edits ?? model.image.profiles.generations)
    : (model.image.profiles.generations ?? model.image.profiles.edits);
}

/**
 * Opt-in parameter preparation: merges defaults, scrubs stale incompatible defaults,
 * completes image `(aspect_ratio, resolution)` pairs, strips first-frame conflicting video `ratio`,
 * optionally packs `output` / converts music `duration -> music_length_ms`, and optionally enforces
 * a caller-requested browser mesh polygon cap (`maxMeshFaces`) on base 3D operations.
 */
export function prepareModelParameters(
  model: NormalizedMediaModel,
  input: Record<string, unknown>,
  options: PrepareParametersOptions = {},
): PreparedParametersResult {
  const warnings: string[] = [];
  const baseDefaults: Record<string, unknown> = { ...(options.defaults ?? {}) };
  if (model.audio?.audioKind === 'speech' && model.audio.defaultVoice && baseDefaults.voice === undefined) {
    baseDefaults.voice = model.audio.defaultVoice;
  }
  const resolved: Record<string, unknown> = { ...baseDefaults, ...input };
  const isEdit =
    options.mode === 'edit' ||
    Boolean(options.hasInputImage) ||
    (Array.isArray(resolved.images) && resolved.images.length > 0);

  // 1. Video default scrubbing & first-frame adaptive ratio handling
  if (model.modality === 'video' && model.video) {
    const vid = model.video;
    const frameImage =
      Array.isArray(resolved.images) &&
      resolved.images.some(
        img => isRecord(img) && (img.role === 'first_frame' || img.role === 'last_frame'),
      );
    const usesInputRatio = (Boolean(options.hasInputImage) || frameImage) && vid.firstFrameFollowsInputRatio;
    if (usesInputRatio && input.ratio === undefined && resolved.ratio !== undefined && resolved.ratio !== 'adaptive') {
      delete resolved.ratio;
      warnings.push('Stripped saved ratio default because first-frame video follows the input image aspect ratio.');
    }
    if (resolved.ratio !== undefined && input.ratio === undefined && vid.ratios) {
      if (typeof resolved.ratio !== 'string' || !vid.ratios.values.includes(resolved.ratio)) {
        delete resolved.ratio;
      }
    }
    if (resolved.resolution !== undefined && input.resolution === undefined && vid.resolutions) {
      if (typeof resolved.resolution !== 'string' || !vid.resolutions.values.includes(resolved.resolution)) {
        delete resolved.resolution;
      }
    }
    if (resolved.duration !== undefined && input.duration === undefined) {
      const autoAllowed = resolved.duration === -1 && vid.supportsAutoDuration;
      const validBasic =
        typeof resolved.duration === 'number' && Number.isInteger(resolved.duration) && resolved.duration > 0;
      if (!autoAllowed && (!validBasic || (vid.durations && !vid.durations.values.includes(resolved.duration as number)))) {
        delete resolved.duration;
      }
    }
  }

  // 2. Audio music duration <-> music_length_ms conflict prevention
  if (model.audio?.audioKind === 'music') {
    const usesSecondsWire = model.audio.durationBounds?.unit === 'seconds';
    if (input.music_length_ms !== undefined && input.duration === undefined) {
      delete resolved.duration;
    } else if (input.duration !== undefined && input.music_length_ms === undefined) {
      delete resolved.music_length_ms;
    }
    if (
      !usesSecondsWire &&
      options.convertMusicDurationToMs &&
      typeof resolved.duration === 'number' &&
      resolved.music_length_ms === undefined
    ) {
      resolved.music_length_ms = Math.round(resolved.duration * 1000);
      delete resolved.duration;
    } else if (usesSecondsWire && typeof resolved.duration === 'number') {
      resolved.duration = Math.round(resolved.duration);
    }
  }

  // 3. Image profile pair auto-completion & optional `output` packing
  let packedOutput: OutputProfile | undefined;
  if (model.modality === 'image' && model.image) {
    const profileEnv = imageProfileEnvelopeFor(model, isEdit);
    const exactEnv = imageProfileEnvelopeFor(model, isEdit, true);
    if (resolved.size !== undefined && input.size === undefined && exactEnv) {
      const allowedAliases = exactEnv.legacyAliases ? Object.keys(exactEnv.legacyAliases) : [];
      if (typeof resolved.size !== 'string' || !allowedAliases.includes(resolved.size)) {
        delete resolved.size;
      }
    }
    if (profileEnv && (resolved.aspect_ratio !== undefined || resolved.resolution !== undefined)) {
      if (resolved.aspect_ratio !== undefined && input.aspect_ratio === undefined) {
        if (!profileEnv.profiles.some(p => p.aspect_ratio === resolved.aspect_ratio)) {
          delete resolved.aspect_ratio;
        }
      }
      if (resolved.resolution !== undefined && input.resolution === undefined) {
        if (!profileEnv.profiles.some(p => p.resolution === resolved.resolution)) {
          delete resolved.resolution;
        }
      }
      const hasRatio = resolved.aspect_ratio !== undefined;
      const hasRes = resolved.resolution !== undefined;
      if (hasRatio && hasRes) {
        if (
          input.aspect_ratio === undefined &&
          input.resolution === undefined &&
          !profileEnv.profiles.some(
            p => p.aspect_ratio === resolved.aspect_ratio && p.resolution === resolved.resolution,
          )
        ) {
          delete resolved.aspect_ratio;
          delete resolved.resolution;
        }
      } else if (hasRatio && typeof resolved.aspect_ratio === 'string') {
        const matching = profileEnv.profiles.filter(p => p.aspect_ratio === resolved.aspect_ratio);
        const preferred = matching.find(p => p.resolution === profileEnv.default?.resolution) ?? matching[0];
        if (preferred) resolved.resolution = preferred.resolution;
      } else if (hasRes && typeof resolved.resolution === 'string') {
        const matching = profileEnv.profiles.filter(p => p.resolution === resolved.resolution);
        const preferred = matching.find(p => p.aspect_ratio === profileEnv.default?.aspect_ratio) ?? matching[0];
        if (preferred) resolved.aspect_ratio = preferred.aspect_ratio;
      }
    }
    if (
      options.packImageOutput &&
      resolved.output === undefined &&
      typeof resolved.aspect_ratio === 'string' &&
      typeof resolved.resolution === 'string'
    ) {
      packedOutput = {
        aspect_ratio: resolved.aspect_ratio,
        resolution: resolved.resolution,
      };
      resolved.output = packedOutput;
      delete resolved.aspect_ratio;
      delete resolved.resolution;
    } else if (
      isRecord(resolved.output) &&
      typeof resolved.output.aspect_ratio === 'string' &&
      typeof resolved.output.resolution === 'string'
    ) {
      packedOutput = {
        aspect_ratio: resolved.output.aspect_ratio,
        resolution: resolved.output.resolution,
      };
    }
  }

  // 4. Spatial optional browser mesh face cap (ONLY on base ops that accept mesh face param!)
  if (model.spatial?.meshFaceParam && options.maxMeshFaces !== undefined && options.maxMeshFaces > 0) {
    const faceParam = model.spatial.meshFaceParam;
    const op = options.operation;
    const opAcceptsFace = !op || faceParam.operations.includes(op);
    if (opAcceptsFace) {
      const rawVal = resolved[faceParam.key];
      if (typeof rawVal === 'number' && Number.isFinite(rawVal) && rawVal > options.maxMeshFaces) {
        const clamped = Math.max(faceParam.min, Math.floor(options.maxMeshFaces));
        resolved[faceParam.key] = clamped;
        warnings.push(`Clamped ${faceParam.key} from ${rawVal} to ${clamped} (maxMeshFaces).`);
      } else if (rawVal === undefined && faceParam.defaultValue !== undefined && faceParam.defaultValue > options.maxMeshFaces) {
        resolved[faceParam.key] = Math.max(faceParam.min, Math.floor(options.maxMeshFaces));
      }
    }
  }

  return {
    parameters: resolved,
    ...(packedOutput ? { output: packedOutput } : {}),
    warnings,
  };
}

function validateFieldValue(
  model: NormalizedMediaModel,
  field: MediaParameterField,
  value: unknown,
  issuePath: string,
  issues: ParameterValidationIssue[],
  depth = 0,
): void {
  if (depth > 16) return;

  if (field.allowCustom && typeof value === 'string' && value.trim().length > 0) {
    return;
  }

  if (field.type === 'enum' && field.choices?.length) {
    const ok = field.choices.some(c => c.value === value);
    if (!ok) {
      issues.push({
        key: issuePath,
        code: 'invalid_choice',
        message: `Invalid ${issuePath}: ${String(value)}. Allowed: ${field.choices.map(c => String(c.value)).join(', ')}.`,
      });
    }
    return;
  }

  if (field.type === 'boolean') {
    if (typeof value !== 'boolean') {
      issues.push({ key: issuePath, code: 'invalid_type', message: `${issuePath} must be a boolean.` });
    }
    return;
  }

  if (field.type === 'integer') {
    if (typeof value !== 'number' || !Number.isInteger(value)) {
      issues.push({ key: issuePath, code: 'invalid_type', message: `${issuePath} must be an integer.` });
    } else if (
      (field.min !== undefined && value < field.min) ||
      (field.max !== undefined && value > field.max)
    ) {
      issues.push({
        key: issuePath,
        code: 'out_of_range',
        message: `${issuePath} must be between ${field.min ?? '-∞'} and ${field.max ?? '∞'}.`,
      });
    }
    return;
  }

  if (field.type === 'number') {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      issues.push({ key: issuePath, code: 'invalid_type', message: `${issuePath} must be a finite number.` });
    } else if (
      (field.min !== undefined && value < field.min) ||
      (field.max !== undefined && value > field.max)
    ) {
      issues.push({
        key: issuePath,
        code: 'out_of_range',
        message: `${issuePath} must be between ${field.min ?? '-∞'} and ${field.max ?? '∞'}.`,
      });
    }
    return;
  }

  if (field.type === 'string' || field.type === 'asset') {
    if (typeof value !== 'string' || (field.required && !value.trim())) {
      issues.push({ key: issuePath, code: 'invalid_type', message: `${issuePath} must be a non-empty string.` });
    }
    return;
  }

  if (field.type === 'object') {
    if (!isPlainObject(value)) {
      issues.push({ key: issuePath, code: 'invalid_type', message: `${issuePath} must be a plain object.` });
      return;
    }
    if (field.nestedFields?.length) {
      for (const child of field.nestedFields) {
        const childPath = `${issuePath}.${child.key}`;
        const childVal = value[child.key];
        if (childVal === undefined) {
          if (child.required) {
            issues.push({
              key: childPath,
              code: 'missing_required',
              message: `${child.label} (${childPath}) is required for ${model.model}.`,
            });
          }
          continue;
        }
        validateFieldValue(model, child, childVal, childPath, issues, depth + 1);
      }
    }
    return;
  }

  if (field.type === 'array') {
    if (!Array.isArray(value)) {
      issues.push({ key: issuePath, code: 'invalid_type', message: `${issuePath} must be an array.` });
      return;
    }
    if (
      (field.minItems !== undefined && value.length < field.minItems) ||
      (field.maxItems !== undefined && value.length > field.maxItems)
    ) {
      issues.push({
        key: issuePath,
        code: 'out_of_range',
        message: `${issuePath} length must be between ${field.minItems ?? 0} and ${field.maxItems ?? '∞'}.`,
      });
    }
    if (field.itemField) {
      for (let i = 0; i < value.length; i++) {
        validateFieldValue(model, field.itemField, value[i], `${issuePath}[${i}]`, issues, depth + 1);
      }
    }
  }
}

function hasTopLevelKeyValue(
  key: string,
  topLevel: Readonly<Record<string, unknown>> | undefined,
  params: Record<string, unknown>,
  options: PrepareParametersOptions,
): boolean {
  if (key === 'prompt') {
    if (topLevel && Object.hasOwn(topLevel, 'prompt')) {
      return hasNonEmptyValue(topLevel.prompt);
    }
    if (options.prompt !== undefined) {
      return hasNonEmptyValue(options.prompt);
    }
    return hasNonEmptyValue(params.prompt);
  }

  if (key === 'image_asset_ids' || key === 'images' || key === 'image') {
    const imageAliases = ['image_asset_ids', 'images', 'image'] as const;
    if (topLevel && imageAliases.some(alias => Object.hasOwn(topLevel, alias))) {
      return imageAliases.some(alias => Object.hasOwn(topLevel, alias) && hasNonEmptyValue(topLevel[alias]));
    }
    if (options.hasInputImage !== undefined) {
      return Boolean(options.hasInputImage);
    }
    return imageAliases.some(alias => hasNonEmptyValue(params[alias]));
  }

  if (topLevel && Object.hasOwn(topLevel, key)) {
    return hasNonEmptyValue(topLevel[key]);
  }
  return hasNonEmptyValue(params[key]);
}

/**
 * Opt-in structured parameter validator for UI forms, Agent preflight, and dry-run checks.
 * Preserves unknown future AMR server parameters without blocking forward compatibility.
 */
export function validateModelParameters(
  model: NormalizedMediaModel,
  input: Record<string, unknown>,
  options: PrepareParametersOptions = {},
): ParameterValidationResult {
  const prepared = prepareModelParameters(model, input, options);
  const params = prepared.parameters;
  const issues: ParameterValidationIssue[] = [];
  const isEdit =
    options.mode === 'edit' ||
    Boolean(options.hasInputImage) ||
    (Array.isArray(params.images) && params.images.length > 0);

  // Prompt length guard when prompt is supplied
  const promptText =
    options.prompt ??
    (typeof options.topLevel?.prompt === 'string'
      ? options.topLevel.prompt
      : typeof params.prompt === 'string'
        ? params.prompt
        : typeof params.text === 'string'
          ? params.text
          : undefined);
  if (promptText !== undefined) {
    const opLimit = options.operation ? model.spatial?.operationSpecs[options.operation]?.maxPromptLength : undefined;
    const maxLen = opLimit ?? model.limits.max_prompt_length;
    if (maxLen !== undefined && promptText.trim().length > maxLen) {
      issues.push({
        key: 'prompt',
        code: 'prompt_too_long',
        message: `Prompt exceeds maximum length of ${maxLen} characters for ${model.model}${options.operation ? ` (${options.operation})` : ''}.`,
      });
    }
  }

  // Validate known schema fields (unknown fields pass through for forward compatibility!)
  const fields = getModelFields(model, {
    mode: isEdit ? 'edit' : 'generate',
    operation: options.operation,
    allowedSpatialFormats: options.allowedSpatialFormats,
    registry: options.registry,
  });

  for (const field of fields) {
    const value = params[field.key];
    if (value === undefined) {
      if (field.required) {
        issues.push({
          key: field.key,
          code: 'missing_required',
          message: `${field.label} (${field.key}) is required for ${model.model}.`,
        });
      }
      continue;
    }

    if (field.key === 'duration' && value === -1 && model.video?.supportsAutoDuration) {
      continue;
    }

    validateFieldValue(model, field, value, field.key, issues);

    // Cross-field format & input MIME rules from AMR `capabilities.parameters`
    const outputFormat = typeof params.output_format === 'string' ? params.output_format.toLowerCase() : undefined;
    if (field.requiresFormat?.length) {
      const effectiveFmt = outputFormat ?? String(model.image?.nativeParameters.output_format?.default ?? 'png').toLowerCase();
      if (!field.requiresFormat.map(f => f.toLowerCase()).includes(effectiveFmt)) {
        issues.push({
          key: field.key,
          code: 'invalid_combination',
          message: `${field.key} requires output_format to be one of: ${field.requiresFormat.join(', ')}.`,
        });
      }
    }
    if (field.disallowedFormatsWhen && typeof value === 'string' && outputFormat) {
      const disallowed = Object.hasOwn(field.disallowedFormatsWhen, value)
        ? field.disallowedFormatsWhen[value]
        : undefined;
      if (disallowed?.map(f => f.toLowerCase()).includes(outputFormat)) {
        issues.push({
          key: field.key,
          code: 'invalid_combination',
          message: `${field.key}="${value}" cannot be combined with output_format="${outputFormat}".`,
        });
      }
    }
    if (
      field.requiredInputMimeTypesWhen &&
      (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') &&
      options.inputMimeTypes !== undefined
    ) {
      const valueKey = String(value);
      const requiredMimes = Object.hasOwn(field.requiredInputMimeTypesWhen, valueKey)
        ? field.requiredInputMimeTypesWhen[valueKey]
        : undefined;
      if (requiredMimes?.length) {
        const allowedSet = new Set(requiredMimes.map(m => m.trim().toLowerCase()));
        const normalizedInputs = options.inputMimeTypes
          .map(m => m.split(';')[0].trim().toLowerCase())
          .filter(Boolean);
        const invalidMimes = normalizedInputs.filter(m => !allowedSet.has(m));
        if (normalizedInputs.length === 0 || invalidMimes.length > 0) {
          issues.push({
            key: field.key,
            code: 'invalid_combination',
            message: `${field.key}="${valueKey}" requires input image MIME type to be one of: ${requiredMimes.join(', ')}${invalidMimes.length ? ` (received: ${invalidMimes.join(', ')})` : ''}.`,
          });
        }
      }
    }
  }

  // Modality-specific invariants
  if (model.modality === 'image' && model.image) {
    const profileEnv = imageProfileEnvelopeFor(model, isEdit);
    const exactEnv = imageProfileEnvelopeFor(model, isEdit, true);
    if (params.size !== undefined && params.output !== undefined) {
      issues.push({ key: 'size', code: 'invalid_combination', message: 'Cannot combine size with output.' });
    }
    if (params.size !== undefined && (params.aspect_ratio !== undefined || params.resolution !== undefined)) {
      issues.push({ key: 'size', code: 'invalid_combination', message: 'Cannot combine size with aspect_ratio or resolution.' });
    }
    if (params.output !== undefined && (params.aspect_ratio !== undefined || params.resolution !== undefined)) {
      issues.push({ key: 'output', code: 'invalid_combination', message: 'Cannot combine output with aspect_ratio or resolution.' });
    }
    if (params.output !== undefined) {
      const out = params.output;
      const extraKeys = isRecord(out) ? Object.keys(out).filter(k => k !== 'aspect_ratio' && k !== 'resolution') : [];
      if (
        !isRecord(out) ||
        extraKeys.length > 0 ||
        typeof out.aspect_ratio !== 'string' ||
        !out.aspect_ratio.trim() ||
        typeof out.resolution !== 'string' ||
        !out.resolution.trim()
      ) {
        issues.push({
          key: 'output',
          code: 'invalid_type',
          message: 'output must be an object with non-empty aspect_ratio and resolution strings.',
        });
      } else if (
        profileEnv &&
        !profileEnv.profiles.some(p => p.aspect_ratio === out.aspect_ratio && p.resolution === out.resolution)
      ) {
        issues.push({
          key: 'output',
          code: 'invalid_combination',
          message: `Output profile ${out.aspect_ratio} / ${out.resolution} is not available for ${model.model}.`,
        });
      }
    }
    if (profileEnv && typeof params.aspect_ratio === 'string' && typeof params.resolution === 'string') {
      if (!profileEnv.profiles.some(p => p.aspect_ratio === params.aspect_ratio && p.resolution === params.resolution)) {
        const available = compatibleImageResolutions(model, params.aspect_ratio, isEdit ? 'edit' : 'generate') ?? [];
        issues.push({
          key: 'resolution',
          code: 'invalid_combination',
          message: `Resolution ${params.resolution} is not available for aspect ratio ${params.aspect_ratio}${available.length ? ` (available: ${available.join(', ')})` : ''}.`,
        });
      }
    }
    if (params.size !== undefined) {
      if (typeof params.size !== 'string' || !params.size.trim()) {
        issues.push({ key: 'size', code: 'invalid_type', message: 'size must be a non-empty string.' });
      } else if (exactEnv && exactEnv.legacyAliases && !Object.hasOwn(exactEnv.legacyAliases, params.size)) {
        issues.push({
          key: 'size',
          code: 'invalid_choice',
          message: `Size ${params.size} is not supported for ${model.model}. Allowed legacy sizes: ${Object.keys(exactEnv.legacyAliases).join(', ')}.`,
        });
      } else if (exactEnv && !exactEnv.legacyAliases) {
        issues.push({
          key: 'size',
          code: 'unsupported_parameter',
          message: `Model ${model.model} requires aspect_ratio and resolution (or output) instead of legacy size.`,
        });
      }
    }
    if (isEdit && model.inputs.maxImages === 0) {
      issues.push({
        key: 'images',
        code: 'unsupported_parameter',
        message: `Model ${model.model} does not accept reference/edit images (max_input_images is 0).`,
      });
    }
  } else if (model.modality === 'video' && model.video) {
    const vid = model.video;
    if (params.aspect_ratio !== undefined) {
      issues.push({ key: 'aspect_ratio', code: 'unsupported_parameter', message: 'AMR video models use ratio, not aspect_ratio.' });
    }
    if (params.duration_seconds !== undefined) {
      issues.push({ key: 'duration_seconds', code: 'unsupported_parameter', message: 'AMR video models use duration (integer seconds), not duration_seconds.' });
    }
    if (vid.audioMode === 'always_on' && params.generate_audio === false) {
      issues.push({
        key: 'generate_audio',
        code: 'invalid_choice',
        message: `Model ${model.model} permanently generates native audio and rejects generate_audio=false.`,
      });
    }
    const frameImage =
      Array.isArray(params.images) &&
      params.images.some(img => isRecord(img) && (img.role === 'first_frame' || img.role === 'last_frame'));
    if ((Boolean(options.hasInputImage) || frameImage) && vid.firstFrameFollowsInputRatio) {
      if (input.ratio !== undefined && input.ratio !== 'adaptive') {
        issues.push({
          key: 'ratio',
          code: 'invalid_combination',
          message: `First-frame video on ${model.model} follows the input image aspect ratio; omit ratio or set "adaptive".`,
        });
      }
    }
  } else if (model.audio) {
    if (model.audio.audioKind === 'music') {
      if (params.voice !== undefined) {
        issues.push({ key: 'voice', code: 'unsupported_parameter', message: 'voice is only supported for speech models.' });
      }
      if (params.duration_seconds !== undefined) {
        issues.push({ key: 'duration_seconds', code: 'unsupported_parameter', message: 'Music models use duration or music_length_ms, not duration_seconds.' });
      }
      if (input.duration !== undefined && input.music_length_ms !== undefined) {
        issues.push({ key: 'music_length_ms', code: 'invalid_combination', message: 'Cannot combine duration with music_length_ms.' });
      }
    } else if (model.audio.audioKind === 'sfx') {
      if (params.voice !== undefined) {
        issues.push({ key: 'voice', code: 'unsupported_parameter', message: 'voice is only supported for speech models.' });
      }
      if (params.duration !== undefined || params.music_length_ms !== undefined) {
        const bounds = model.audio.durationBounds;
        issues.push({
          key: 'duration_seconds',
          code: 'unsupported_parameter',
          message: `Sound effects models use duration_seconds (${bounds?.minSeconds ?? 0.5}–${bounds?.maxSeconds ?? 30}).`,
        });
      }
    }
  } else if (model.spatial) {
    const sp = model.spatial;
    if (options.operation) {
      if (sp.operations.length > 0 && !sp.operations.includes(options.operation)) {
        issues.push({
          key: 'operation',
          code: 'operation_not_supported',
          message: `Operation "${options.operation}" is not supported for ${model.model}. Supported: ${sp.operations.join(', ')}.`,
        });
      } else {
        const spec = sp.operationSpecs[options.operation];
        if (spec) {
          if (sp.meshFaceParam && !spec.acceptsMeshFaceParam && input[sp.meshFaceParam.key] !== undefined) {
            issues.push({
              key: sp.meshFaceParam.key,
              code: 'unsupported_parameter',
              message: `${sp.meshFaceParam.key} is only supported on base generation operations (${sp.meshFaceParam.operations.join(', ')}), not "${options.operation}".`,
            });
          }
          for (const reqKey of spec.requiredParams ?? []) {
            if (!hasNonEmptyValue(params[reqKey])) {
              issues.push({
                key: reqKey,
                code: 'missing_required',
                message: `Operation "${options.operation}" on ${model.model} requires parameters.${reqKey}.`,
              });
            }
          }
          if (spec.anyOfParams?.length) {
            const satisfied = spec.anyOfParams.some(group =>
              group.every(key => hasNonEmptyValue(params[key])),
            );
            if (!satisfied) {
              const described = spec.anyOfParams.map(g => g.join(' + ')).join(' OR ');
              issues.push({
                key: spec.anyOfParams[0][0],
                code: 'missing_required',
                message: `Operation "${options.operation}" on ${model.model} requires one of: ${described}.`,
              });
            }
          }
          const enforceTopLevel = options.topLevel !== undefined || options.checkTopLevel === true;
          if (enforceTopLevel) {
            for (const topKey of spec.requiredTopLevel ?? []) {
              if (!hasTopLevelKeyValue(topKey, options.topLevel, params, options)) {
                issues.push({
                  key: topKey,
                  code: 'missing_required',
                  message: `Operation "${options.operation}" on ${model.model} requires top-level ${topKey}.`,
                });
              }
            }
            if (spec.anyOfTopLevelOrParams?.length) {
              const satisfied = spec.anyOfTopLevelOrParams.some(group =>
                group.every(entry => {
                  if (entry.startsWith('parameters.')) {
                    return hasNonEmptyValue(params[entry.slice('parameters.'.length)]);
                  }
                  return hasTopLevelKeyValue(entry, options.topLevel, params, options);
                }),
              );
              if (!satisfied) {
                const described = spec.anyOfTopLevelOrParams.map(g => g.join(' + ')).join(' OR ');
                const firstKey = spec.anyOfTopLevelOrParams[0][0];
                issues.push({
                  key: firstKey.startsWith('parameters.') ? firstKey.slice('parameters.'.length) : firstKey,
                  code: 'missing_required',
                  message: `Operation "${options.operation}" on ${model.model} requires one of: ${described}.`,
                });
              }
            }
          }
        }
      }
    }
  }

  return {
    ok: issues.length === 0,
    issues,
    prepared,
  };
}

/**
 * Validate parameters and throw a structured `MediaSdkError` (`code: 'invalid_parameters'`) on failure.
 */
export function assertValidModelParameters(
  model: NormalizedMediaModel,
  input: Record<string, unknown>,
  options: PrepareParametersOptions = {},
): PreparedParametersResult {
  const result = validateModelParameters(model, input, options);
  if (!result.ok) {
    const first = result.issues[0];
    throw new MediaSdkError(
      result.issues.map(i => i.message).join(' '),
      {
        code: 'invalid_parameters',
        source: 'local',
        invalidParam: first?.key,
        invalidReason: first?.code,
        issues: result.issues.map(i => ({ path: i.key, message: i.message })),
      },
    );
  }
  return result.prepared;
}
