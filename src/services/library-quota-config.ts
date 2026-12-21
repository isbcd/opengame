import type { AppConfig } from '../infra/config.ts';

export type BillingUnavailablePolicy = 'fail_open' | 'fail_closed';
export type LibraryQuotaModality = 'image' | 'video' | 'audio';

const GIB = 1024 ** 3;
const MIB = 1024 ** 2;

/** Decided plan tiers in GiB; overridable through `LIBRARY_QUOTA_TIERS_GIB_JSON`. */
export const DEFAULT_LIBRARY_QUOTA_TIERS_GIB: Readonly<Record<string, number>> = {
  free: 1,
  plus: 5,
  pro: 20,
  max: 100,
  enterprise: 500,
};

export type LibraryQuotaConfigInput = Pick<
  AppConfig,
  | 'LIBRARY_QUOTA_HARD_BLOCK_ENABLED'
  | 'LIBRARY_QUOTA_TIERS_GIB_JSON'
  | 'LIBRARY_QUOTA_WARNING_RATIO'
  | 'LIBRARY_QUOTA_CRITICAL_RATIO'
  | 'LIBRARY_QUOTA_BILLING_UNAVAILABLE_POLICY'
  | 'LIBRARY_QUOTA_RESERVATION_TTL_SEC'
  | 'LIBRARY_QUOTA_GENERATION_ESTIMATE_IMAGE_MIB'
  | 'LIBRARY_QUOTA_GENERATION_ESTIMATE_VIDEO_MIB'
  | 'LIBRARY_QUOTA_GENERATION_ESTIMATE_AUDIO_MIB'
>;

export interface LibraryQuotaSettings {
  /** Lower-cased plan name -> quota in bytes. `free` is always present. */
  tiers: Readonly<Record<string, number>>;
  warningRatio: number;
  criticalRatio: number;
  hardBlockEnabled: boolean;
  billingUnavailablePolicy: BillingUnavailablePolicy;
  reservationTtlSec: number;
  generationEstimateBytes: Readonly<Record<LibraryQuotaModality, number>>;
}

/** Safe observe-only defaults used when no configuration is supplied (tests, tooling). */
export const DEFAULT_LIBRARY_QUOTA_SETTINGS: LibraryQuotaSettings = {
  tiers: tiersFromGib(DEFAULT_LIBRARY_QUOTA_TIERS_GIB),
  warningRatio: 0.8,
  criticalRatio: 0.95,
  hardBlockEnabled: false,
  billingUnavailablePolicy: 'fail_open',
  reservationTtlSec: 1_800,
  generationEstimateBytes: { image: 10 * MIB, video: 200 * MIB, audio: 20 * MIB },
};

function tiersFromGib(gib: Readonly<Record<string, number>>): Record<string, number> {
  const tiers: Record<string, number> = {};
  for (const [name, value] of Object.entries(gib)) {
    if (Number.isFinite(value) && value >= 0) tiers[name.trim().toLowerCase()] = Math.floor(value * GIB);
  }
  return tiers;
}

/** Builds the runtime settings from the validated application config. */
export function libraryQuotaSettingsFromConfig(config: LibraryQuotaConfigInput): LibraryQuotaSettings {
  let overrides: Record<string, number> = {};
  if (config.LIBRARY_QUOTA_TIERS_GIB_JSON) {
    try {
      const parsed: unknown = JSON.parse(config.LIBRARY_QUOTA_TIERS_GIB_JSON);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        overrides = Object.fromEntries(
          Object.entries(parsed as Record<string, unknown>).filter(
            (entry): entry is [string, number] => typeof entry[1] === 'number',
          ),
        );
      }
    } catch {
      // fail-open: a malformed override falls back to the decided defaults instead of disabling quota reporting.
    }
  }
  return {
    tiers: tiersFromGib({ ...DEFAULT_LIBRARY_QUOTA_TIERS_GIB, ...overrides }),
    warningRatio: config.LIBRARY_QUOTA_WARNING_RATIO,
    criticalRatio: Math.max(config.LIBRARY_QUOTA_WARNING_RATIO, config.LIBRARY_QUOTA_CRITICAL_RATIO),
    hardBlockEnabled: config.LIBRARY_QUOTA_HARD_BLOCK_ENABLED,
    billingUnavailablePolicy: config.LIBRARY_QUOTA_BILLING_UNAVAILABLE_POLICY,
    reservationTtlSec: config.LIBRARY_QUOTA_RESERVATION_TTL_SEC,
    generationEstimateBytes: {
      image: Math.floor(config.LIBRARY_QUOTA_GENERATION_ESTIMATE_IMAGE_MIB * MIB),
      video: Math.floor(config.LIBRARY_QUOTA_GENERATION_ESTIMATE_VIDEO_MIB * MIB),
      audio: Math.floor(config.LIBRARY_QUOTA_GENERATION_ESTIMATE_AUDIO_MIB * MIB),
    },
  };
}

/** Quota in bytes for a billing plan; unknown plans fall back to the Free tier. */
export function quotaForPlan(plan: string | null | undefined, settings: LibraryQuotaSettings): number {
  const key = (plan ?? 'free').trim().toLowerCase();
  const normalized = key === 'go' ? 'free' : key;
  return settings.tiers[normalized] ?? settings.tiers.free ?? DEFAULT_LIBRARY_QUOTA_SETTINGS.tiers.free;
}
