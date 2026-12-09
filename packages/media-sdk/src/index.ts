/**
 * `@opendesignai/media-sdk` — Runtime-agnostic core entry point.
 *
 * Zero Node-only built-ins: safe for Cloud, Edge/Workers, Browser, Deno, Bun, and Node 20+.
 * For Node.js long-running HTTP transport (bypassing undici's 300s headersTimeout) and
 * streaming file upload/download helpers, import `@opendesignai/media-sdk/node`.
 * For the optional pure-data AMR fallback registry (with external override support),
 * import `@opendesignai/media-sdk/registry`.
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

export type { ListModelsOptions } from './modalities/catalog.ts';
export type {
  AuthProvider,
  BinaryUploadSource,
  DownloadedMedia,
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
