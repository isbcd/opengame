/**
 * `@opendesignai/media-sdk/capabilities` — Complete AMR capability, parameter schema,
 * discovery, and opt-in preflight validation engine across all 5 modalities.
 *
 * Runtime-agnostic (zero `node:*` imports): safe for Cloud, Edge/Workers, Browser, Studio UI, MCP, and Node.
 */

export { AMR_PUBLIC_CATALOG_SNAPSHOT, getAmrPublicCatalogSnapshot } from './snapshot.generated.ts';

export {
  fetchPublicMediaCatalog,
  getSnapshotPublicCatalog,
  snapshotModelToPublicModel,
  clearPublicCatalogCache,
  invalidatePublicCatalogCache,
  PUBLIC_CATALOG_CACHE_MAX_ENTRIES,
  type InvalidatePublicCatalogCacheOptions,
  type LoadedPublicCatalog,
  type PublicCatalogCacheEntry,
} from './public-catalog.ts';

export {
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
} from './normalize.ts';

export {
  mapWireKeyToStandard,
  classifyParameterTier,
  humanizeParameterKey,
  formatResolutionLabel,
  sortResolutions,
  sortQualityValues,
  canonicalModelKind,
  modalityForKind,
} from './taxonomy.ts';

export type {
  AmrPublicCatalogSnapshot,
  AmrSnapshotModel,
  CapabilityFieldChoice,
  CapabilityFieldLocation,
  CapabilityFieldTier,
  CapabilityFieldType,
  CompactImageResolutionGroup,
  CompactModelParameterField,
  CompactModelParameterSummary,
  FetchPublicCatalogOptions,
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
  ParameterValidationIssueCode,
  ParameterValidationResult,
  PreparedParametersResult,
  PrepareParametersOptions,
  PublicCatalogEndpoint,
  PublicCatalogModel,
  PublicCatalogPricing,
  PublicCatalogPricingTier,
  PublicMediaCatalogResponse,
  SpatialOperationSpec,
} from './types.ts';
