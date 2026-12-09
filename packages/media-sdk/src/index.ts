/**
 * `@opendesignai/media-sdk` — Runtime-agnostic core entry point.
 *
 * Zero Node-only built-ins: safe for Cloud, Edge/Workers, Browser, Deno, Bun, and Node 20+.
 *
 * Subpath exports:
 *   - `@opendesignai/media-sdk`              — Full client + unified AMR capability/schema engine
 *   - `@opendesignai/media-sdk/capabilities` — Standalone AMR capability normalizer, UI/Agent parameter discovery & opt-in preflight validator
 *   - `@opendesignai/media-sdk/registry`     — Pure-data AMR fallback registry (extensible via remote JSON)
 *   - `@opendesignai/media-sdk/node`         — Node.js 17-min HTTP transport & atomic resumable file upload/download
 *   - `@opendesignai/media-sdk/types`        — Types-only import
 */

export {
  createMediaClient,
  DEFAULT_TIMEOUTS,
  OFFICIAL_AMR_ORIGIN,
  type MediaClient,
} from './client.ts';

export {
  MediaSdkError,
  isMediaSdkError,
  redactSecrets,
  parseRetryAfterMs,
  type MediaErrorSource,
  type MediaSdkErrorOptions,
  type MediaValidationIssue,
} from './errors.ts';

export {
  AMR_UPLOAD_MEDIA_KINDS,
  AMR_DEFAULT_UPLOAD_LIMITS,
  detectMediaType,
  detectUploadMime,
  uploadKindForMime,
  extensionForContentType,
  type DetectedMediaType,
} from './media-type.ts';

export {
  createIdempotencyKey,
  normalizeMediaBaseUrl,
  assertSafeDownloadUrl,
  isTransientTransportError,
} from './http.ts';

export {
  AMR_PUBLIC_CATALOG_SNAPSHOT,
  fetchPublicMediaCatalog,
  getSnapshotPublicCatalog,
  clearPublicCatalogCache,
  normalizeMediaModel,
  normalizeCatalog,
  describeKnownModel,
  listKnownModels,
  getModelFields,
  compatibleImageResolutions,
  compactImageProfileConstraints,
  compactModelParameterSummary,
  prepareModelParameters,
  validateModelParameters,
  assertValidModelParameters,
  mapWireKeyToStandard,
  classifyParameterTier,
  humanizeParameterKey,
  formatResolutionLabel,
  type LoadedPublicCatalog,
  type AmrPublicCatalogSnapshot,
  type AmrSnapshotModel,
  type CapabilityFieldChoice,
  type CapabilityFieldLocation,
  type CapabilityFieldTier,
  type CapabilityFieldType,
  type CompactImageResolutionGroup,
  type CompactModelParameterField,
  type CompactModelParameterSummary,
  type FetchPublicCatalogOptions,
  type GetModelFieldsOptions,
  type MediaParameterField,
  type ModelInputContract,
  type NormalizedAudioCapabilities,
  type NormalizedImageCapabilities,
  type NormalizedMediaModel,
  type NormalizedSpatialCapabilities,
  type NormalizedVideoCapabilities,
  type NormalizeModelOptions,
  type ParameterValidationIssue,
  type ParameterValidationIssueCode,
  type ParameterValidationResult,
  type PreparedParametersResult,
  type PrepareParametersOptions,
  type PublicCatalogEndpoint,
  type PublicCatalogModel,
  type PublicCatalogPricing,
  type PublicCatalogPricingTier,
  type PublicMediaCatalogResponse,
  type SpatialOperationSpec,
} from './capabilities/index.ts';

export type {
  DescribeModelOptions,
  ListModelsOptions,
  ListNormalizedModelsOptions,
} from './modalities/catalog.ts';

export type {
  AuthProvider,
  BinaryUploadSource,
  DownloadedMedia,
  ImageCancelResult,
  ImageEditRequest,
  ImageGenerateRequest,
  ImageGenerationResult,
  ImageMediaModelCapabilities,
  ImageParameterSpec,
  ImageTaskState,
  MediaAssetInput,
  MediaCatalogModel,
  MediaClientOptions,
  MediaInputLimits,
  MediaModality,
  MediaModelKind,
  MediaProgressEvent,
  MediaProgressPhase,
  MediaRegistry,
  MediaRegistryData,
  MediaRegistryPatch,
  MediaSpatialFallback,
  MediaSpatialOperationRequirement,
  MediaSpatialParameter,
  MediaSpeechVoice,
  MediaTaskCheckpoint,
  MediaTimeouts,
  MediaVideoAudioFallback,
  OmniReferenceTaskType,
  OutputProfile,
  OutputProfileEnvelope,
  PreparedUploadCandidate,
  PreparedUploadResult,
  PriceParameterEnvelope,
  PricingEstimateRequest,
  PricingEstimateResult,
  RemoteMediaAsset,
  RequestControlOptions,
  SpatialArtifact,
  SpatialDomain,
  SpatialDownloadOptions,
  SpatialGenerateRequest,
  SpatialGenerationResult,
  SpatialTaskState,
  TaskSubmissionReceipt,
  UploadByteLimits,
  UploadedAsset,
  UploadMediaKind,
  UploadOptions,
  VideoDownloadOptions,
  VideoGenerateRequest,
  VideoGenerationResult,
  VideoImageInput,
  VideoImageRole,
  VideoMediaModelCapabilities,
  VideoTaskState,
  AudioGenerationResult,
  AudioMusicRequest,
  AudioSoundEffectsRequest,
  AudioSpeechRequest,
  AudioTaskState,
} from './types.ts';
