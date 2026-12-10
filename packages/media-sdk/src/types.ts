/**
 * Public TypeScript contracts for `@opendesignai/media-sdk`.
 *
 * Wire shapes mirror `core/amr` `origin/main` ADR 0005 (`GET /api/v1/media/models`,
 * `/uploads`, `/images/*`, `/videos/*`, `/audio/*`, `/3d/*`, `/worlds/*`, `/pricing/estimate`).
 * Runtime-agnostic: zero Node-only types so Cloud, Edge, Browser, and Node callers share one contract.
 */

import type { MediaErrorCategory, MediaErrorSource, MediaSdkErrorSource } from './errors.ts';
import type { MediaConcurrencyOptions } from './scheduler.ts';

export type { MediaErrorCategory, MediaErrorSource, MediaSdkErrorSource };

export type MediaModality = 'image' | 'video' | 'audio' | '3d' | 'world';

export type MediaModelKind =
  | 'image'
  | 'video'
  | 'audio_speech'
  | 'audio_music'
  | 'audio_sound_effects'
  | '3d_generations'
  | 'world_generations';

export type UploadMediaKind = 'image' | 'audio' | 'video';

export type AuthRequestContext = {
  readonly scopeKey?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly url: string;
  readonly method: string;
};

export type AuthCredential =
  | string
  | { readonly kind: 'bearer'; readonly token: string }
  | { readonly type: 'bearer'; readonly token: string }
  | {
      readonly kind: 'internal';
      readonly internalToken: string;
      readonly headers?: Readonly<Record<string, string>>;
    }
  | { readonly kind: 'none' };

export type AuthProvider =
  | AuthCredential
  | ((ctx: AuthRequestContext) => AuthCredential | Promise<AuthCredential>);

export type MediaAttribution = {
  readonly sourceProduct: string;
  readonly jobId?: string;
};

export type SubmitRetryPolicy = 'conservative' | 'aggressive';

export type SubmitRetryOptions = {
  readonly policy?: SubmitRetryPolicy;
  readonly maxAttempts?: number;
  readonly maxTransportRetries?: number;
  readonly maxInProgressRetries?: number;
  readonly maxBusyRetries?: number;
  readonly baseDelayMs?: number;
};

export type MediaProgressPhase =
  | 'queued_locally'
  | 'uploading'
  | 'submitting'
  | 'queued'
  | 'running'
  | 'generating'
  | 'reconnecting'
  | 'downloading'
  | 'delivering'
  | 'succeeded'
  | 'failed';

export type MediaProgressEvent = {
  readonly phase: MediaProgressPhase;
  readonly modality?: MediaModality;
  readonly model?: string;
  readonly taskId?: string;
  readonly status?: string;
  readonly unknownStatus?: boolean;
  readonly attempt?: number;
  readonly queuePosition?: number;
  readonly queueDepth?: number;
  readonly downloadedBytes?: number;
  readonly totalBytes?: number;
};

export type MediaTaskCheckpoint = {
  readonly modality: MediaModality;
  readonly model: string;
  readonly taskId: string;
  readonly idempotencyKey: string;
  readonly operation?: string;
  readonly submittedAt: number;
};

export type MediaTelemetryFailurePhase =
  | 'queue'
  | 'upload'
  | 'submit'
  | 'poll'
  | 'download'
  | 'delivery'
  | 'unknown';

/**
 * Credential-free, structured lifecycle metrics emitted via `onTelemetry`.
 * Host products (e.g. OpenGame v2 tracking / Cloud OpenTelemetry / PostHog) map these
 * directly into their own telemetry pipeline without duplicating timing or error classification.
 * Never contains prompts, URLs, file paths, or credentials.
 */
export type MediaTelemetryEvent = {
  readonly event: 'task_submitted' | 'task_finished';
  readonly modality: MediaModality;
  readonly model: string;
  readonly operation: string;
  readonly outcome?: 'succeeded' | 'failed' | 'cancelled';
  readonly scopeKey?: string;
  readonly plan?: string;
  readonly taskId?: string;
  readonly requestId?: string;
  readonly hasRemoteTaskId: boolean;
  readonly remoteTerminal: boolean;
  readonly queueWaitMs: number;
  readonly uploadMs: number;
  readonly submitMs: number;
  readonly remoteMs: number;
  readonly endToEndMs: number;
  readonly reconnectedCount: number;
  readonly assetCount: number;
  readonly failurePhase?: MediaTelemetryFailurePhase;
  readonly errorCode?: string;
  readonly errorSource?: string;
  readonly errorCategory?: MediaErrorCategory;
  readonly httpStatus?: number;
  readonly invalidParam?: string;
  readonly invalidReason?: string;
  readonly retryable?: boolean;
};

export type PreparedUploadCandidate = {
  readonly bytes: Uint8Array;
  readonly mimeType: string;
  readonly kind: UploadMediaKind;
  readonly filename?: string;
  /** Present when recovering from HTTP 413 `asset_too_large` (e.g. legacy 2 MiB origin cap). */
  readonly targetMaxBytes?: number;
  readonly attempt: number;
};

export type PreparedUploadResult = {
  readonly bytes: Uint8Array;
  readonly mimeType: string;
  readonly filename?: string;
};

export type MediaTimeouts = {
  readonly request?: number;
  readonly upload?: number;
  readonly download?: number;
  readonly image?: number;
  readonly video?: number;
  readonly audio?: number;
  readonly '3d'?: number;
  readonly world?: number;
};

export type UploadByteLimits = {
  readonly image?: number;
  readonly audio?: number;
  readonly video?: number;
};

// ── Catalog & Pricing Contracts (ADR 0005) ───────────────────────────────────

export type PriceParameterEnvelope<T> = {
  readonly values: readonly T[];
  readonly default?: T;
};

export type OutputProfile = {
  readonly aspect_ratio: string;
  readonly resolution: string;
};

export type OutputProfileEnvelope = {
  readonly profiles: readonly OutputProfile[];
  readonly default?: OutputProfile;
  readonly legacyAliases?: Readonly<Record<string, OutputProfile>>;
};

export type ImageParameterSpec = {
  readonly type: 'enum' | 'integer' | 'number' | 'boolean' | 'asset' | 'string';
  readonly values?: readonly string[];
  readonly min?: number;
  readonly max?: number;
  readonly default?: string | number | boolean;
  readonly operations?: readonly ('image_generations' | 'image_edits')[];
  readonly requires_format?: readonly string[];
  readonly disallowed_formats_when?: Readonly<Record<string, readonly string[]>>;
  readonly required_input_mime_types_when?: Readonly<Record<string, readonly string[]>>;
};

export type ImageMediaModelCapabilities = {
  readonly edits?: boolean;
  readonly max_input_images?: number;
  readonly sizes?: readonly string[] | PriceParameterEnvelope<string>;
  readonly quality?: readonly string[] | PriceParameterEnvelope<string>;
  readonly profiles?: {
    readonly generations?: OutputProfileEnvelope;
    readonly edits?: OutputProfileEnvelope;
  };
  readonly parameters?: Readonly<Record<string, ImageParameterSpec>>;
  readonly [key: string]: unknown;
};

export type VideoMediaModelCapabilities = {
  readonly max_input_images?: number;
  readonly max_input_videos?: number;
  readonly max_input_audios?: number;
  readonly max_total_inputs?: number;
  readonly durations?: readonly number[] | PriceParameterEnvelope<number>;
  readonly resolutions?: readonly string[] | PriceParameterEnvelope<string>;
  readonly ratios?: readonly string[] | PriceParameterEnvelope<string>;
  readonly audio?: readonly string[] | PriceParameterEnvelope<string>;
  readonly prompt_optional?: boolean;
  readonly supported_output_formats?: readonly string[];
  readonly supports_return_last_frame?: boolean;
  readonly supports_watermark?: boolean;
  readonly allow_standalone_last_frame?: boolean;
  readonly supported_input_image_mimes?: readonly string[];
  readonly concurrency_slot_ttl_seconds?: number;
  readonly [key: string]: unknown;
};

export type MediaInputLimits = {
  readonly max_file_bytes?: number;
  readonly allowed_mime_types?: readonly string[];
  readonly max_prompt_length?: number;
  readonly motion_max_prompt_length?: number;
};

export type MediaCatalogModel = {
  readonly model: string;
  readonly kind: MediaModelKind;
  readonly display_name?: string;
  readonly enabled?: boolean;
  readonly description?: string;
  readonly llm_description?: string;
  readonly recommended_capabilities?: readonly string[];
  readonly limits?: MediaInputLimits;
  readonly operations?: readonly string[];
  readonly capabilities: Record<string, unknown>;
  readonly [key: string]: unknown;
};

export type PricingEstimateRequest = {
  readonly model: string;
  readonly operation?: 'generations' | 'edits';
  readonly taskOperation?: string;
  readonly mode?: 'exact' | 'range';
  readonly size?: string;
  readonly resolution?: string;
  readonly ratio?: string;
  readonly duration?: number;
  readonly inputImages?: number;
  readonly hasVideoInput?: boolean;
  readonly audio?: string;
  readonly quality?: string;
  readonly webSearch?: boolean;
  readonly highThinking?: boolean;
  readonly inputCharacters?: number;
  readonly audioDurationMillis?: number;
  readonly headers?: Record<string, string>;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly deadlineAt?: number;
  readonly auth?: AuthProvider;
  readonly workspaceId?: string;
  readonly scopeKey?: string;
  readonly maxResponseBytes?: number;
};

export type PricingEstimateResult = {
  readonly credits: number;
  readonly exact: boolean;
  readonly isEstimate: boolean;
  readonly range: boolean;
};

// ── Optional Thin Registry Contract ──────────────────────────────────────────

export type MediaSpeechVoice = {
  readonly value: string;
  readonly label: string;
  readonly previewUrl?: string;
};

export type MediaVideoAudioFallback = 'always_on' | 'toggle_on';

export type MediaSpatialParameter = {
  readonly key: string;
  readonly type?: string;
  readonly enum?: readonly (string | number | boolean)[];
  readonly default?: string | number | boolean;
  readonly min?: number;
  readonly max?: number;
  readonly required?: boolean;
  readonly description?: string;
};

export type MediaSpatialOperationRequirement = {
  readonly requiredParams?: readonly string[];
  readonly anyOfParams?: readonly (readonly string[])[];
  readonly maxPromptLength?: number;
};

export type MediaSpatialFallback = {
  readonly kind: '3d_generations' | 'world_generations';
  readonly displayName: string;
  readonly operations: readonly string[];
  readonly limits?: Readonly<Pick<MediaInputLimits, 'max_prompt_length' | 'motion_max_prompt_length'>>;
  readonly meshFaceParam?: {
    readonly key: 'face_count' | 'face_limit';
    readonly min: number;
    readonly max: number;
    readonly defaultValue?: number;
  };
  readonly parameters?: readonly MediaSpatialParameter[];
  readonly operationRequirements?: Readonly<Record<string, MediaSpatialOperationRequirement>>;
};

export type MediaRegistryData = {
  readonly speechVoices: Readonly<Record<string, readonly MediaSpeechVoice[]>>;
  readonly imageReferenceCaps: Readonly<Record<string, number>>;
  readonly videoAudioFallbacks: Readonly<Record<string, MediaVideoAudioFallback>>;
  readonly firstFrameRatioModels: readonly string[];
  readonly spatialFallbacks: Readonly<Record<string, MediaSpatialFallback>>;
};

export type MediaRegistryPatch = {
  readonly speechVoices?: Readonly<Record<string, readonly MediaSpeechVoice[]>>;
  readonly imageReferenceCaps?: Readonly<Record<string, number>>;
  readonly videoAudioFallbacks?: Readonly<Record<string, MediaVideoAudioFallback>>;
  readonly firstFrameRatioModels?: readonly string[];
  readonly spatialFallbacks?: Readonly<Record<string, MediaSpatialFallback>>;
};

export interface MediaRegistry {
  readonly data: MediaRegistryData;
  getSpeechVoices(modelId: string): MediaSpeechVoice[] | undefined;
  getImageReferenceCap(modelId: string): number | undefined;
  getVideoAudioFallback(modelId: string): MediaVideoAudioFallback | undefined;
  isFirstFrameRatioModel(modelId: string): boolean;
  getSpatialFallback(modelId: string): MediaSpatialFallback | undefined;
  patchCatalogModel(model: MediaCatalogModel): MediaCatalogModel;
  extend(patch: MediaRegistryPatch): MediaRegistry;
}

// ── Uploads & Assets ─────────────────────────────────────────────────────────

export type BinaryUploadSource =
  | Uint8Array
  | ArrayBuffer
  | Blob
  | {
      readonly bytes: Uint8Array | ArrayBuffer;
      readonly mimeType?: string;
      readonly filename?: string;
    };

export type SingleUseStreamUploadSource = {
  readonly stream: ReadableStream<Uint8Array> | AsyncIterable<Uint8Array>;
  readonly byteLength: number;
  readonly mimeType: string;
  readonly filename?: string;
  readonly sha256?: string;
};

export type ReplayableStreamUploadSource = {
  readonly createStream: () => ReadableStream<Uint8Array> | AsyncIterable<Uint8Array>;
  readonly byteLength: number;
  readonly mimeType: string;
  readonly filename?: string;
  readonly sha256?: string;
};

export type StreamUploadSource =
  | SingleUseStreamUploadSource
  | ReplayableStreamUploadSource
  | ReadableStream<Uint8Array>;

export type UploadSource = BinaryUploadSource | StreamUploadSource;

export type MediaUploadInput = UploadSource;

export type MediaAssetInput = { readonly assetId: string } | UploadSource;

export type UploadOptions = {
  readonly mimeType?: string;
  readonly filename?: string;
  /** Required when passing a direct `ReadableStream<Uint8Array>` as the upload source. */
  readonly byteLength?: number;
  /** Optional caller-supplied SHA-256 hex digest metadata for streaming uploads. */
  readonly sha256?: string;
  readonly idempotencyKey?: string;
  /** Optional explicit Idempotency-Key for `/uploads/:id/commit` (defaults to `${idempotencyKey}-c`). */
  readonly commitIdempotencyKey?: string;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly deadlineAt?: number;
  readonly auth?: AuthProvider;
  readonly workspaceId?: string;
  readonly scopeKey?: string;
  /** Extra API headers sent ONLY to OpenDesign API upload/commit endpoints (NEVER forwarded to presigned storage PUT). */
  readonly headers?: Record<string, string>;
  readonly maxResponseBytes?: number;
  readonly onProgress?: (event: MediaProgressEvent) => void | Promise<void>;
};

export type UploadedAsset = {
  readonly assetId: string;
  readonly mimeType: string;
  readonly bytes: number;
  readonly kind: UploadMediaKind;
  readonly sha256?: string;
};

export type RemoteMediaAsset = {
  readonly asset_id?: string;
  readonly url: string;
  readonly mime_type?: string;
  readonly size_bytes?: number;
  readonly expires_at?: string;
  readonly [key: string]: unknown;
};

export type DownloadedMedia = {
  readonly bytes: Uint8Array;
  readonly mimeType: string;
  readonly extension: string;
  readonly contentType?: string;
  readonly finalUrl?: string;
};

export type MediaDownloadOptions = {
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly deadlineAt?: number;
  readonly range?: string;
  readonly maxBytes?: number;
  readonly auth?: AuthProvider;
  readonly workspaceId?: string;
  readonly scopeKey?: string;
  readonly onProgress?: (event: MediaProgressEvent) => void | Promise<void>;
};

// ── Shared Execution Options ─────────────────────────────────────────────────

export type RequestControlOptions = {
  readonly idempotencyKey?: string;
  readonly headers?: Record<string, string>;
  readonly auth?: AuthProvider;
  readonly workspaceId?: string;
  readonly attribution?: MediaAttribution;
  readonly submitRetry?: SubmitRetryOptions;
  readonly maxResponseBytes?: number;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  /** Shared absolute epoch ms deadline across multi-step pipelines (e.g. 3D base -> rig -> retarget). */
  readonly deadlineAt?: number;
  readonly pollIntervalMs?: number;
  /** Tenant/user isolation key for concurrency queuing (e.g. `userId` in multi-tenant Cloud backends). */
  readonly scopeKey?: string;
  /** Membership plan tier for dynamic concurrency limits (e.g. `'free'`, `'go'`, `'plus'`, `'pro'`, `'max'`). */
  readonly plan?: string;
  /** Higher values run earlier within the same concurrency scope (default `0`, ties break FIFO). */
  readonly priority?: number;
  readonly onProgress?: (event: MediaProgressEvent) => void | Promise<void>;
  readonly onTaskSubmitted?: (checkpoint: MediaTaskCheckpoint) => void | Promise<void>;
  /** Credential-free structured lifecycle metrics hook for host telemetry (e.g. OpenGame v2 tracking / Cloud OTel). */
  readonly onTelemetry?: (event: MediaTelemetryEvent) => void | Promise<void>;
};

export type TaskSubmissionReceipt = {
  readonly taskId: string;
  readonly status: string;
  readonly model: string;
  readonly idempotencyKey: string;
  readonly raw: Record<string, unknown>;
};

// ── Image Modality ───────────────────────────────────────────────────────────

export type ImageGenerateRequest = RequestControlOptions & {
  readonly model: string;
  readonly prompt: string;
  readonly output?: OutputProfile;
  /** Convenience shorthand packed into `output: { aspect_ratio, resolution }` when both are supplied. */
  readonly aspectRatio?: string;
  readonly resolution?: string;
  readonly size?: string;
  readonly quality?: string;
  /** Any AMR-supported native scalar parameters (e.g. `output_format`, `background`, `seed`, `n`, `thinking_level`, `web_search`, `watermark`, ...). */
  readonly parameters?: Record<string, unknown>;
};

export type ImageEditRequest = ImageGenerateRequest & {
  /** One or more input images (pre-uploaded `{ assetId }` or raw binary auto-uploaded via `/uploads`). */
  readonly images: readonly MediaAssetInput[];
  /** Optional edit mask image (auto-uploaded and bound to `mask_asset_id` when supplied). */
  readonly mask?: MediaAssetInput;
  /** Optional markup annotation image (auto-uploaded and bound to `markup_asset_id` when supplied). */
  readonly markup?: MediaAssetInput;
};

export type ImageCancelResult = {
  readonly taskId: string;
  readonly status: 'cancelled' | string;
};

export type ImageTaskState = {
  readonly taskId: string;
  readonly status: string;
  readonly model: string;
  readonly quality?: string;
  readonly requestId?: string;
  readonly assets: readonly RemoteMediaAsset[];
  readonly error?: { readonly code?: string; readonly message?: string; readonly retryable?: boolean };
  readonly raw: Record<string, unknown>;
};

export type ImageGenerationResult = ImageTaskState & {
  readonly idempotencyKey?: string;
  downloadAsset(index?: number, options?: MediaDownloadOptions): Promise<DownloadedMedia>;
  downloadAll(options?: MediaDownloadOptions): Promise<DownloadedMedia[]>;
};

// ── Video Modality ───────────────────────────────────────────────────────────

export type VideoImageRole = 'first_frame' | 'last_frame' | 'reference';

export type VideoImageInput = {
  readonly input: MediaAssetInput;
  readonly role?: VideoImageRole;
};

export type OmniReferenceTaskType = 'auto' | 'reference' | 'edit' | 'extend';

export type VideoGenerateRequest = RequestControlOptions & {
  readonly model: string;
  readonly prompt?: string;
  readonly images?: readonly VideoImageInput[];
  readonly videos?: readonly MediaAssetInput[];
  readonly audios?: readonly MediaAssetInput[];
  readonly omniReferenceTaskType?: OmniReferenceTaskType;
  readonly ratio?: string;
  readonly duration?: number;
  readonly resolution?: string;
  readonly generateAudio?: boolean;
  readonly watermark?: boolean;
  readonly outputFormat?: 'mp4' | 'mov' | string;
  readonly returnLastFrame?: boolean;
  /** Forward-compatible passthrough for newly opened AMR video parameters. */
  readonly parameters?: Record<string, unknown>;
};

export type VideoTaskState = {
  readonly taskId: string;
  readonly status: string;
  readonly model?: string;
  readonly error?: { readonly code?: string; readonly message?: string; readonly retryable?: boolean };
  readonly raw: Record<string, unknown>;
};

export type VideoDownloadOptions = MediaDownloadOptions;

export type VideoGenerationResult = VideoTaskState & {
  readonly idempotencyKey?: string;
  downloadContent(options?: VideoDownloadOptions): Promise<DownloadedMedia>;
  downloadLastFrame(options?: VideoDownloadOptions): Promise<DownloadedMedia>;
};

// ── Audio Modality ───────────────────────────────────────────────────────────

export type AudioSpeechRequest = RequestControlOptions & {
  readonly model: string;
  readonly voice: string;
  readonly text: string;
  readonly parameters?: Record<string, unknown>;
};

export type AudioMusicRequest = RequestControlOptions & {
  readonly model: string;
  readonly prompt: string;
  /** Convenience duration in seconds; converted to `music_length_ms` (default) or integer `duration` when `durationWireKey === 'duration'`. */
  readonly durationSeconds?: number;
  /** Wire field used when `durationSeconds` is supplied (`music_length_ms` for ElevenLabs-style routes; `duration` for seconds/minute-billed Atlas routes). */
  readonly durationWireKey?: 'music_length_ms' | 'duration';
  readonly musicLengthMs?: number;
  readonly parameters?: Record<string, unknown>;
};

export type AudioSoundEffectsRequest = RequestControlOptions & {
  readonly model: string;
  readonly text: string;
  readonly durationSeconds?: number;
  readonly loop?: boolean;
  readonly promptInfluence?: number;
  readonly parameters?: Record<string, unknown>;
};

export type AudioTaskState = {
  readonly taskId: string;
  readonly status: string;
  readonly model: string;
  readonly requestId?: string;
  readonly assets: readonly RemoteMediaAsset[];
  /** Speech word/character alignment timestamps or provider metadata returned beside the asset. */
  readonly result?: Record<string, unknown>;
  readonly error?: { readonly code?: string; readonly message?: string; readonly retryable?: boolean };
  readonly raw: Record<string, unknown>;
};

export type AudioGenerationResult = AudioTaskState & {
  readonly idempotencyKey?: string;
  downloadAsset(index?: number, options?: MediaDownloadOptions): Promise<DownloadedMedia>;
};

// ── Spatial (3D & World) Modalities ──────────────────────────────────────────

export type SpatialDomain = '3d' | 'world';

export type SpatialArtifact = {
  readonly name: string;
  readonly format?: string;
  readonly mime_type?: string;
  readonly size_bytes?: number;
  readonly content_path?: string;
  readonly [key: string]: unknown;
};

export type SpatialGenerateRequest = RequestControlOptions & {
  readonly model: string;
  readonly operation: string;
  readonly prompt?: string;
  /** Zero or more reference images (pre-uploaded `{ assetId }` or raw binaries auto-uploaded via `/uploads`). */
  readonly images?: readonly MediaAssetInput[];
  /** Arbitrary model-native spatial parameters forwarded verbatim to AMR. */
  readonly parameters?: Record<string, unknown>;
};

export type SpatialTaskState = {
  readonly domain: SpatialDomain;
  readonly taskId: string;
  readonly status: string;
  readonly model?: string;
  readonly progress?: number;
  readonly artifacts: readonly SpatialArtifact[];
  readonly error?: { readonly code?: string; readonly message?: string; readonly retryable?: boolean };
  readonly raw: Record<string, unknown>;
};

export type SpatialDownloadOptions = MediaDownloadOptions & {
  readonly artifact?: string;
};

export type SpatialGenerationResult = SpatialTaskState & {
  readonly idempotencyKey?: string;
  downloadArtifact(artifact?: string, options?: Omit<SpatialDownloadOptions, 'artifact'>): Promise<DownloadedMedia>;
  downloadAllArtifacts(options?: Omit<SpatialDownloadOptions, 'artifact'>): Promise<Array<{ readonly artifact: SpatialArtifact; readonly media: DownloadedMedia }>>;
};

export type MediaTaskResult =
  | ImageGenerationResult
  | VideoGenerationResult
  | AudioGenerationResult
  | SpatialGenerationResult
  | ImageTaskState
  | VideoTaskState
  | AudioTaskState
  | SpatialTaskState;

// ── Durable Delivery Contracts ───────────────────────────────────────────────

export type DeliveryArtifactKind =
  | 'image'
  | 'video'
  | 'video_last_frame'
  | 'audio'
  | '3d_artifact'
  | 'world_artifact';

export type DeliveryArtifactDescriptor = {
  readonly name: string;
  readonly kind: DeliveryArtifactKind;
  readonly url?: string;
  readonly authenticated: boolean;
  readonly assetId?: string;
  readonly artifactName?: string;
  readonly index?: number;
  readonly mimeType?: string;
  readonly format?: string;
  readonly sizeBytes?: number;
  readonly expiresAt?: string;
};

export type RemoteTaskOutput = {
  readonly taskId: string;
  readonly modality: MediaModality;
  readonly model?: string;
  readonly status: string;
  readonly requestId?: string;
  readonly idempotencyKey?: string;
  readonly artifacts: readonly DeliveryArtifactDescriptor[];
  readonly metadata?: Record<string, unknown>;
  readonly capturedAt: number;
};

export type DeliveryState = 'remote_succeeded' | 'delivered' | 'delivery_failed';

export type DeliveryErrorSummary = {
  readonly code: string;
  readonly category: MediaErrorCategory;
  readonly message: string;
  readonly retryable: boolean;
  readonly status?: number;
};

export type DeliveryRecord<TReceipt = unknown> = {
  readonly state: DeliveryState;
  readonly taskId: string;
  readonly modality: MediaModality;
  readonly model?: string;
  readonly remoteOutput: RemoteTaskOutput;
  readonly receipts?: readonly TReceipt[];
  readonly attempts: number;
  readonly lastError?: DeliveryErrorSummary;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly deliveredAt?: number;
};

export interface StagingStore<TReceipt = unknown> {
  get(taskId: string): DeliveryRecord<TReceipt> | undefined | Promise<DeliveryRecord<TReceipt> | undefined>;
  set(record: DeliveryRecord<TReceipt>): void | Promise<void>;
  delete?(taskId: string): void | Promise<void>;
  list?(): readonly DeliveryRecord<TReceipt>[] | Promise<readonly DeliveryRecord<TReceipt>[]>;
}

// ── Client Options & Interface ───────────────────────────────────────────────

export type MediaClientOptions = {
  readonly auth: AuthProvider;
  /** Defaults to `https://amr-api.open-design.ai`. Trailing `/api/v1/media` is tolerated and normalized. */
  readonly baseUrl?: string;
  /** Custom Fetch implementation (e.g. `createNodeHttpFetch()` from `@opendesignai/media-sdk/node`). */
  readonly fetcher?: typeof fetch;
  /** Default headers attached to AMR API requests (never forwarded to external presigned storage/CDN hosts). */
  readonly headers?: Readonly<Record<string, string>>;
  /** Optional AMR workspace ID sent via `X-Vela-Workspace-Id` on API requests (overridable per request). */
  readonly workspaceId?: string;
  /** First-class AMR attribution pair (`X-Source-Product` + `X-OpenMotion-Job-Id`) injected on write/submit requests. */
  readonly attribution?: MediaAttribution;
  readonly timeouts?: MediaTimeouts;
  readonly pollIntervalMs?: number;
  readonly maxUploadBytes?: UploadByteLimits;
  /** Maximum JSON response size in bytes enforced by `apiJson` (default 16 MiB). */
  readonly maxResponseBytes?: number;
  /** Enables safe idempotent retries on official AMR (defaults to `true` on official origin and `false` on custom origins unless explicitly set). */
  readonly idempotentRetries?: boolean;
  /** Submit retry policy (`'conservative'` default only retries transport errors & 409 in-progress; `'aggressive'` opts into bounded 5xx/busy retries). */
  readonly submitRetryPolicy?: SubmitRetryPolicy;
  /** Fine-grained submit retry controls (overridable per request). */
  readonly submitRetry?: SubmitRetryOptions;
  /** Allow private/loopback download redirect targets (defaults to `false` for SSRF safety; set `true` for local test servers). */
  readonly allowPrivateUrls?: boolean;
  /** Optional thin fallback registry (`createMediaRegistry()` from `@opendesignai/media-sdk/registry`). */
  readonly registry?: MediaRegistry;
  /** Optional session guard invoked before retrying uploads/submits (e.g. abort if signed-in account changed). */
  readonly verifyBeforeRetry?: () => void | Promise<void>;
  /** Optional binary preparation hook (e.g. image resize/compress with alpha preservation; also called on HTTP 413 recovery). */
  readonly prepareUpload?: (candidate: PreparedUploadCandidate) => PreparedUploadResult | Promise<PreparedUploadResult>;
  /**
   * Optional client-side concurrency queue, multi-tier / per-tenant rate limiter, and adaptive 429 lane backpressure.
   * Pass `true` for sensible defaults, or a `MediaConcurrencyOptions` object (including dynamic `limit`/`plan` or a Redis `leaseAdapter`).
   */
  readonly concurrency?: boolean | MediaConcurrencyOptions;
  readonly onProgress?: (event: MediaProgressEvent) => void | Promise<void>;
  readonly onTaskSubmitted?: (checkpoint: MediaTaskCheckpoint) => void | Promise<void>;
  /** Credential-free structured lifecycle metrics hook for host telemetry (e.g. OpenGame v2 tracking / Cloud OTel). */
  readonly onTelemetry?: (event: MediaTelemetryEvent) => void | Promise<void>;
};
