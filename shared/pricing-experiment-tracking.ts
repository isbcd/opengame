import { createHash } from 'node:crypto';
import { uuid } from '../tracking/core.ts';
import { loadDeviceIdentity, type DeviceIdentity } from '../tracking/device.ts';
import { currentProductId } from './product-identity.ts';
import { isPricingExperimentHook, pricingExperimentId, pricingSurfaces, pricingCampaignStates, type PricingSurface, type PricingCampaignState, type PricingExperimentHook } from './pricing-experiment.ts';
import { YEAR_END_ENDS_AT } from './year-end-campaign.ts';
import type { OmTracking } from './tracking.ts';
import type { DeploymentMode } from './agent-runtimes.ts';
import type { AccountSummary } from './provider-directory.ts';

export function pricingExperimentArm(device: DeviceIdentity): 'control' | 'treatment' | 'unassigned' {
  if (device.device_id_source !== 'platform' || !/^omd_[0-9a-f]{64}$/.test(device.device_id)) return 'unassigned';
  // Versioned namespace; identical devices remain in the same arm across entries and installations.
  const bucket = createHash('sha256').update(pricingExperimentId + '\0' + device.device_id).digest().readUInt32BE(0);
  return bucket < 0x80000000 ? 'control' : 'treatment';
}

export function pricingExperimentEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  // Follow the existing opt-in server environment flag convention (kernel-mode.ts).
  return ['1', 'true', 'yes'].includes(env.OPENGAME_PRICING_AA_ENABLED?.trim().toLowerCase() ?? '');
}

type PricingEntry = {
  product: string;
  env: NodeJS.ProcessEnv;
  mode: DeploymentMode;
  state: AccountSummary['state'];
  hookId: unknown;
  entryId: unknown;
  surface?: unknown;
  campaignState?: unknown;
};

function eligible(input: PricingEntry): input is PricingEntry & { hookId: PricingExperimentHook; entryId: string } {
  return input.product === 'opengame' && input.mode === 'local' && input.env.OPENMOTION_DEPLOYMENT_MODE?.trim().toLowerCase() !== 'cloud'
    && input.state === 'signed-out' && isPricingExperimentHook(input.hookId)
    && typeof input.entryId === 'string' && uuid.test(input.entryId);
}

function closedValue<T extends string>(value: unknown, choices: readonly T[], fallback: T): T {
  return typeof value === 'string' && (choices as readonly string[]).includes(value) ? value as T : fallback;
}

function entrySurface(input: PricingEntry): PricingSurface {
  const surface = closedValue(input.surface, pricingSurfaces, 'unknown');
  return (surface === 'header' || surface === 'sidebar') && input.hookId !== 'header_pricing' ? 'unknown' : surface;
}

/** Permanent surface eligibility is shared by QA A/A and the subsequent fleet rollout gate. */
export function isPostCampaignPricingEntry(input: PricingEntry & { occurredAt: string }): boolean {
  const surface = entrySurface(input);
  return eligible(input) && (surface === 'header' || surface === 'sidebar')
    && input.campaignState === 'inactive' && Date.parse(input.occurredAt) >= YEAR_END_ENDS_AT;
}

export function pricingEntryFields(input: PricingEntry & { occurredAt: string; device: DeviceIdentity }) {
  if (!eligible(input)) return undefined;
  const aa = pricingExperimentEnabled(input.env) && isPostCampaignPricingEntry(input);
  return {
    experiment_id: pricingExperimentId,
    experiment_phase: aa ? 'aa' : 'baseline',
    experiment_arm: aa ? pricingExperimentArm(input.device) : 'control',
    hook_id: input.hookId,
    pricing_surface: entrySurface(input),
    pricing_campaign_state: closedValue<PricingCampaignState>(input.campaignState, pricingCampaignStates, 'unknown'),
    entry_id: input.entryId,
    entry_occurred_at: input.occurredAt,
  } as const;
}

// Independent of navigation and authorization. Never send a device identifier to Studio or a URL:
// the existing tracking sender attaches the same pseudonymous device_id to the entry event.
// AMR receipts retain the product-prefixed entry_id, which is the cross-service join key.
export async function trackPricingEntry(
  tracking: OmTracking | undefined, state: AccountSummary['state'], params: URLSearchParams, dnt: boolean, mode: DeploymentMode,
) {
  if (dnt || !tracking?.enabled()) return;
  const single = (key: string) => params.getAll(key).length === 1 ? params.get(key) : null;
  const input: PricingEntry = {
    product: currentProductId(), env: process.env, state, mode,
    hookId: single('pricing_hook_id'), entryId: single('pricing_entry_id'),
    surface: single('pricing_surface'), campaignState: single('pricing_campaign_state'),
  };
  if (!eligible(input)) return;
  const occurredAt = new Date().toISOString();
  const fields = pricingEntryFields({ ...input, occurredAt, device: await loadDeviceIdentity() });
  if (fields) tracking.track('pricing_entry_attribution', fields, undefined, 'mcp');
}
