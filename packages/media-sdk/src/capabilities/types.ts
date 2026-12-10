/**
 * Unified capability, parameter schema, discovery, and opt-in validation types
 * for `@opendesignai/media-sdk/capabilities`.
 *
 * Runtime-agnostic: zero Node-only types.
 */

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
  SpatialDomain,
  VideoImageRole,
} from '../types.ts';

// ── Public AMR Catalog (`GET /api/v1/public/media/catalog`) ──────────────────

export type PublicCatalogEndpoint = {
  readonly method: 'GET' | 'POST' | 'DELETE' | string;
  readonly path: string;
};

export type PublicCatalogPricingTier = {
  readonly label: string;
  readonly rate_usd: number;
};

export type PublicCatalogPricing = {
  readonly unit: string;
  readonly display: string;
  readonly tiers: readonly PublicCatalogPricingTier[];
};

export type PublicCatalogModel = {
  readonly model: string;
  readonly name?: string;
  readonly kind: string;
  readonly description?: string;
  readonly llm_description?: string;
  readonly recommended_capabilities?: readonly string[];
  readonly endpoints?: readonly PublicCatalogEndpoint[];
  readonly limits?: MediaInputLimits;
  readonly pricing?: PublicCatalogPricing;
  readonly input_schema?: Record<string, unknown>;
  readonly voices_count?: number;
  readonly [key: string]: unknown;
};

export type PublicMediaCatalogResponse = {
  readonly catalog_version?: string;
  readonly models: readonly PublicCatalogModel[];
};

export type LoadedPublicCatalog = {
  readonly catalogVersion: string;
  readonly models: readonly PublicCatalogModel[];
  readonly byModel: ReadonlyMap<string, PublicCatalogModel>;
  readonly source: 'live' | 'cache' | 'snapshot';
  readonly fetchedAt: number;
  /** `true` when serving an expired last-good live entry or snapshot fallback after a live fetch failure. */
  readonly stale?: boolean;
  /** Redacted error summary explaining why a stale or snapshot catalog was served. */
  readonly staleReason?: string;
};

export type PublicCatalogCacheEntry = {
  readonly expiresAt: number;
  readonly value: LoadedPublicCatalog;
};

export type InvalidatePublicCatalogCacheOptions = {
  readonly cache?: Map<string, PublicCatalogCacheEntry>;
  readonly cacheKey?: string;
};

export type AmrSnapshotModel = {
  readonly model: string;
  readonly name?: string;
  readonly kind: MediaModelKind;
  readonly displayName?: string;
  readonly status?: 'active' | 'upcoming';
  readonly description?: string;
  readonly llmDescription?: string;
  readonly recommendedCapabilities?: readonly string[];
  readonly endpoints?: readonly PublicCatalogEndpoint[];
  readonly limits?: MediaInputLimits;
  readonly pricing?: PublicCatalogPricing;
  readonly voicesCount?: number;
  readonly inputSchema?: Record<string, unknown>;
  /** Extra ADR 0005 metadata synced from AMR models.json (e.g. edit profiles, image parameter constraints, upcoming 3D ops). */
  readonly imageCapabilities?: {
    readonly edits?: boolean;
    readonly max_input_images?: number;
    readonly sizes?: readonly string[];
    readonly quality?: { readonly values: readonly string[]; readonly default?: string };
    readonly profiles?: {
      readonly generations?: OutputProfileEnvelope;
      readonly edits?: OutputProfileEnvelope;
    };
    readonly parameters?: Readonly<Record<string, ImageParameterSpec>>;
  };
  readonly operations?: readonly string[];
  readonly parametersSchema?: Record<string, unknown>;
  readonly operationSchemas?: Readonly<Record<string, Record<string, unknown>>>;
};

export type AmrPublicCatalogSnapshot = {
  readonly catalogVersion: string;
  readonly syncedAt: string;
  readonly origin: string;
  readonly models: Readonly<Record<string, AmrSnapshotModel>>;
};

// ── Normalized Parameter Field Taxonomy ──────────────────────────────────────

export type CapabilityFieldTier = 'primary' | 'advanced';

export type CapabilityFieldType =
  | 'enum'
  | 'integer'
  | 'number'
  | 'boolean'
  | 'string'
  | 'asset'
  | 'object'
  | 'array';

export type CapabilityFieldLocation = 'top_level' | 'parameters';

export type CapabilityFieldChoice = {
  readonly value: string | number | boolean;
  readonly label: string;
  readonly previewUrl?: string;
  readonly requires?: Readonly<Record<string, string | number | boolean>>;
};

export type MediaParameterField = {
  /** Provider/AMR wire key (e.g. `aspect_ratio`, `ratio`, `generate_audio`, `audio_params`, `face_count`). */
  readonly key: string;
  /** Canonical cross-provider parameter key (aligned with `@openmotion/multimodal-models`). */
  readonly standardKey?: string;
  /** UI/Agent display tier (`primary` quick controls vs collapsible `advanced` parameters). */
  readonly tier: CapabilityFieldTier;
  /** Where this parameter belongs on the wire (`top_level` request body vs nested `parameters` object). */
  readonly location: CapabilityFieldLocation;
  /** Human-readable display label. */
  readonly label: string;
  readonly type: CapabilityFieldType;
  readonly required: boolean;
  readonly default?: string | number | boolean;
  readonly choices?: readonly CapabilityFieldChoice[];
  readonly min?: number;
  readonly max?: number;
  readonly step?: number;
  /** Choices are suggestions; any other non-empty string value is also accepted (e.g. custom TTS voice IDs). */
  readonly allowCustom?: boolean;
  readonly presentation?: 'ratio' | 'count';
  readonly description?: string;
  /** Operations this parameter applies to (e.g. `['image_edits']`, `['retopology']`). Omitted means all operations. */
  readonly operations?: readonly string[];
  /** Output formats required when this parameter is used (e.g. `['gif']` for `frame_count`). */
  readonly requiresFormat?: readonly string[];
  /** Output formats disallowed for specific values of this parameter (e.g. `background: 'transparent'` disallows `jpeg`). */
  readonly disallowedFormatsWhen?: Readonly<Record<string, readonly string[]>>;
  /** Required input image MIME types for specific values of this parameter. */
  readonly requiredInputMimeTypesWhen?: Readonly<Record<string, readonly string[]>>;
  /** Structured child fields when `type === 'object'` (e.g. `audio_params`, `voice_settings`). */
  readonly nestedFields?: readonly MediaParameterField[];
  /** Minimum number of array items when `type === 'array'`. */
  readonly minItems?: number;
  /** Maximum number of array items when `type === 'array'`. */
  readonly maxItems?: number;
  /** Item schema when `type === 'array'` (supports primitive, enum, object with `nestedFields`, or nested array). */
  readonly itemField?: MediaParameterField;
  /** Stable UI/discovery ordering index. */
  readonly uiOrder: number;
};

// ── Unified Input & Modality Capabilities ────────────────────────────────────

export type ModelInputContract = {
  readonly acceptsImages: boolean;
  readonly maxImages: number;
  readonly imageRoles?: readonly VideoImageRole[];
  readonly acceptsVideos: boolean;
  readonly maxVideos: number;
  readonly acceptsAudios: boolean;
  readonly maxAudios: number;
  readonly maxTotalInputs?: number;
  readonly allowStandaloneLastFrame?: boolean;
  readonly promptOptional: boolean;
  readonly maxPromptLength?: number;
  readonly allowedMimeTypes?: readonly string[];
  readonly maxFileBytes?: number;
  readonly supportsMask?: boolean;
  readonly supportsMarkup?: boolean;
};

export type NormalizedImageCapabilities = {
  readonly supportsEdits: boolean;
  readonly maxInputImages: number;
  readonly profiles?: {
    readonly generations?: OutputProfileEnvelope;
    readonly edits?: OutputProfileEnvelope;
  };
  readonly hasMultiRatioProfiles: boolean;
  readonly sizes?: {
    readonly values: readonly string[];
    readonly default?: string;
  };
  readonly quality?: {
    readonly values: readonly string[];
    readonly default?: string;
  };
  readonly nativeParameters: Readonly<Record<string, ImageParameterSpec>>;
};

export type NormalizedVideoCapabilities = {
  readonly ratios?: {
    readonly values: readonly string[];
    readonly default?: string;
  };
  readonly resolutions?: {
    readonly values: readonly string[];
    readonly default?: string;
  };
  readonly durations?: {
    readonly values: readonly number[];
    readonly default?: number;
    readonly contiguous: boolean;
    readonly min: number;
    readonly max: number;
  };
  readonly supportsAutoDuration: boolean;
  readonly audioMode: 'none' | 'optional' | 'always_on';
  readonly defaultAudioEnabled: boolean;
  readonly firstFrameFollowsInputRatio: boolean;
  readonly outputFormats?: {
    readonly values: readonly string[];
    readonly default?: string;
  };
  readonly supportsWatermark: boolean;
  readonly supportsReturnLastFrame: boolean;
  readonly omniReferenceTaskTypes: readonly OmniReferenceTaskType[];
  readonly concurrencySlotTtlSeconds?: number;
  readonly maxConcurrentTasks?: number;
};

export type NormalizedAudioCapabilities = {
  readonly audioKind: 'speech' | 'music' | 'sfx';
  readonly voices?: readonly MediaSpeechVoice[];
  readonly defaultVoice?: string;
  readonly durationBounds?: {
    readonly minSeconds: number;
    readonly maxSeconds: number;
    readonly unit: 'ms' | 'seconds';
    readonly step?: number;
  };
};

export type SpatialOperationSpec = {
  readonly operation: string;
  readonly requiredTopLevel?: readonly string[];
  readonly requiredParams?: readonly string[];
  readonly anyOfTopLevelOrParams?: readonly (readonly string[])[];
  readonly anyOfParams?: readonly (readonly string[])[];
  readonly maxPromptLength?: number;
  readonly acceptsMeshFaceParam?: boolean;
};

export type NormalizedSpatialCapabilities = {
  readonly domain: SpatialDomain;
  readonly operations: readonly string[];
  readonly operationSpecs: Readonly<Record<string, SpatialOperationSpec>>;
  readonly meshFaceParam?: {
    readonly key: 'face_count' | 'face_limit';
    readonly min: number;
    readonly max: number;
    readonly defaultValue?: number;
    readonly operations: readonly string[];
  };
  readonly outputFormats?: readonly string[];
};

export type NormalizedMediaModel = {
  readonly model: string;
  readonly kind: MediaModelKind;
  readonly modality: MediaModality;
  readonly displayName: string;
  readonly enabled: boolean;
  readonly description?: string;
  readonly llmDescription?: string;
  readonly recommendedCapabilities: readonly string[];
  readonly endpoints: readonly PublicCatalogEndpoint[];
  readonly limits: MediaInputLimits;
  readonly pricing?: PublicCatalogPricing;
  readonly inputs: ModelInputContract;
  readonly image?: NormalizedImageCapabilities;
  readonly video?: NormalizedVideoCapabilities;
  readonly audio?: NormalizedAudioCapabilities;
  readonly spatial?: NormalizedSpatialCapabilities;
  /** Default ordered parameter fields (generate mode, primary + advanced). Call `getModelFields()` to filter by mode/operation/tier. */
  readonly fields: readonly MediaParameterField[];
  readonly sources: {
    readonly authenticated: boolean;
    readonly publicCatalog: boolean;
    readonly snapshot: boolean;
    readonly registry: boolean;
  };
  readonly raw: MediaCatalogModel;
};

// ── Discovery & Compact Agent Summary Contracts ──────────────────────────────

export type GetModelFieldsOptions = {
  readonly mode?: 'generate' | 'edit';
  readonly operation?: string;
  readonly tier?: CapabilityFieldTier | 'all';
  /** Exclude asset-type fields (e.g. `mask_asset_id`, `markup_asset_id`) for callers that do not yet expose mask upload UIs. Defaults to `true` (include). */
  readonly includeAssetFields?: boolean;
  /** Restrict advertised 3D output format choices (`result_format`, `format`) to formats the consumer supports (e.g. `['GLB']` for Three.js). */
  readonly allowedSpatialFormats?: readonly string[];
  /** Optional fallback registry override (`false` disables registry fallbacks without falling back to `defaultAmrRegistry`). */
  readonly registry?: MediaRegistry | false;
};

export type CompactImageResolutionGroup = {
  readonly resolutions: readonly string[];
  readonly resolutionsTotal?: number;
  readonly aspectRatios: readonly string[];
  readonly aspectRatiosTotal?: number;
};

export type CompactModelParameterField = {
  readonly key: string;
  readonly standardKey?: string;
  readonly tier: CapabilityFieldTier;
  readonly type: CapabilityFieldType;
  readonly default?: string | number | boolean;
  readonly min?: number;
  readonly max?: number;
  readonly choices?: readonly (string | number | boolean)[];
  readonly choicesTotal?: number;
  readonly requires?: Readonly<Record<string, Readonly<Record<string, string | number | boolean>>>>;
};

export type CompactModelParameterSummary = {
  readonly model: string;
  readonly modality: MediaModality;
  readonly operation: string;
  readonly fields: readonly CompactModelParameterField[];
  readonly resolutionGroups?: readonly CompactImageResolutionGroup[];
  readonly resolutionGroupsTotal?: number;
  readonly editFields?: readonly CompactModelParameterField[];
  readonly editResolutionGroups?: readonly CompactImageResolutionGroup[];
};

// ── Opt-in Parameter Preparation & Validation Contracts ──────────────────────

export type PrepareParametersOptions = {
  readonly mode?: 'generate' | 'edit';
  readonly operation?: string;
  readonly hasInputImage?: boolean;
  /** Optional saved defaults layered underneath explicit `input` parameters (stale defaults are safely scrubbed). */
  readonly defaults?: Record<string, unknown>;
  /** Optional prompt string (used for SFX/3D prompt length checks when validating). */
  readonly prompt?: string;
  /** Optional browser/consumer mesh polygon cap (e.g. `30_000` for Three.js). Clamps `face_count`/`face_limit` only on base 3D generation ops. */
  readonly maxMeshFaces?: number;
  /** Pack `aspect_ratio` + `resolution` into AMR wire `output: { aspect_ratio, resolution }` (default `false` so UI callers keep flat keys; set `true` for API submission). */
  readonly packImageOutput?: boolean;
  /** Convert `duration` (seconds) into `music_length_ms` for music models (default `false`; set `true` for API submission). */
  readonly convertMusicDurationToMs?: boolean;
  /** Restrict 3D output formats during validation (e.g. `['GLB']`). */
  readonly allowedSpatialFormats?: readonly string[];
  /**
   * Optional top-level request envelope (e.g. `{ prompt, image_asset_ids, images }`) used to validate
   * spatial `requiredTopLevel` and `anyOfTopLevelOrParams` rules.
   */
  readonly topLevel?: Readonly<Record<string, unknown>>;
  /**
   * Enforce spatial `requiredTopLevel` and `anyOfTopLevelOrParams` checks even when `topLevel` is omitted.
   */
  readonly checkTopLevel?: boolean;
  /**
   * Optional MIME types of supplied input images (e.g. `['image/png']`) used to validate
   * image `requiredInputMimeTypesWhen` constraints.
   */
  readonly inputMimeTypes?: readonly string[];
  /** Optional fallback registry override (`false` disables registry fallbacks). */
  readonly registry?: MediaRegistry | false;
};

export type PreparedParametersResult = {
  readonly parameters: Record<string, unknown>;
  readonly output?: OutputProfile;
  readonly warnings: readonly string[];
};

export type ParameterValidationIssueCode =
  | 'missing_required'
  | 'invalid_type'
  | 'invalid_choice'
  | 'out_of_range'
  | 'invalid_combination'
  | 'unsupported_parameter'
  | 'prompt_too_long'
  | 'operation_not_supported';

export type ParameterValidationIssue = {
  readonly key: string;
  readonly code: ParameterValidationIssueCode;
  readonly message: string;
};

export type ParameterValidationResult = {
  readonly ok: boolean;
  readonly issues: readonly ParameterValidationIssue[];
  readonly prepared: PreparedParametersResult;
};

// ── Public Catalog Fetch & Normalization Options ─────────────────────────────

export type FetchPublicCatalogOptions = {
  readonly origin?: string;
  readonly fetcher?: typeof fetch;
  readonly headers?: Readonly<Record<string, string>>;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  /** In-memory cache TTL in ms (default 300_000 = 5 min). Set `0` to disable cache. */
  readonly cacheTtlMs?: number;
  readonly forceRefresh?: boolean;
  /** Fallback to baked-in `AMR_PUBLIC_CATALOG_SNAPSHOT` on network/HTTP error (default `true`). */
  readonly fallbackToSnapshot?: boolean;
  /**
   * Optional caller-owned cache Map. When omitted, the bounded module-global LRU cache
   * (max 64 origins) is used only when neither custom `fetcher` nor custom `headers` is provided
   * (unless `cacheKey` is explicitly specified).
   */
  readonly cache?: Map<string, PublicCatalogCacheEntry>;
  /**
   * Explicit cache key override (e.g. tenant-qualified origin). Opts back into caching when
   * custom `fetcher` or custom `headers` are supplied.
   */
  readonly cacheKey?: string;
};

export type NormalizeModelOptions = {
  readonly publicModel?: PublicCatalogModel;
  readonly snapshot?: AmrPublicCatalogSnapshot | false;
  readonly registry?: MediaRegistry | false;
  readonly authenticated?: boolean;
};
