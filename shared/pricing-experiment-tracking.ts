import { createHash } from 'node:crypto';
import { uuid } from '../tracking/core.ts';
import { loadDeviceIdentity, type DeviceIdentity } from '../tracking/device.ts';
import { currentProductId } from './product-identity.ts';
import { isPricingExperimentHook, pricingExperimentId, pricingSurfaces, pricingCampaignStates, type PricingSurface, type PricingCampaignState, type PricingExperimentHook } from './pricing-experiment.ts';
import { localPricingRollout, type PricingRollout, type RolloutDecision } from './pricing-rollout.ts';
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

export function pricingExperimentLocallyDisabled(env: NodeJS.ProcessEnv): boolean {
  // The former opt-in can suppress enrollment, never bypass the signed remote lease.
  const flag = env.OPENGAME_PRICING_AA_ENABLED;
  return flag !== undefined && !['1', 'true', 'yes'].includes(flag.trim().toLowerCase());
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

function localOpenGame({ product, mode, env }: Pick<PricingEntry, 'product' | 'mode' | 'env'>): boolean {
  return product === 'opengame' && mode === 'local'
    && !['cloud', 'hybrid'].includes(env.OPENMOTION_DEPLOYMENT_MODE?.trim().toLowerCase() ?? '');
}

function eligible(input: PricingEntry): input is PricingEntry & { hookId: PricingExperimentHook; entryId: string } {
  return localOpenGame(input) && input.state === 'signed-out' && isPricingExperimentHook(input.hookId)
    && typeof input.entryId === 'string' && uuid.test(input.entryId);
}

function closedValue<T extends string>(value: unknown, choices: readonly T[], fallback: T): T {
  return typeof value === 'string' && (choices as readonly string[]).includes(value) ? value as T : fallback;
}

function entrySurface(input: PricingEntry): PricingSurface {
  const surface = closedValue(input.surface, pricingSurfaces, 'unknown');
  return (surface === 'header' || surface === 'sidebar') && input.hookId !== 'header_pricing' ? 'unknown' : surface;
}

function permanent(input: PricingEntry): boolean {
  const surface = entrySurface(input);
  return surface === 'header' || surface === 'sidebar';
}

/** The fleet lease is necessary but never sufficient for post-campaign enrollment. */
export function isPostCampaignPricingEntry(input: PricingEntry & { occurredAt: string }): boolean {
  return eligible(input) && permanent(input)
    && input.campaignState === 'inactive' && Date.parse(input.occurredAt) >= YEAR_END_ENDS_AT;
}

export function pricingEntryFields(input: PricingEntry & { occurredAt: string; device: DeviceIdentity; rollout?: RolloutDecision }) {
  if (!eligible(input)) return undefined;
  const arm = pricingExperimentArm(input.device), known = arm !== 'unassigned';
  const postCampaign = isPostCampaignPricingEntry(input);
  let rollout: RolloutDecision = input.rollout ?? { state: 'config_unavailable' };
  if (pricingExperimentLocallyDisabled(input.env)) rollout = { state: 'local_off' };
  else if (rollout.state === 'assigned' && ![rollout.generation, rollout.revision].every(value => typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= 86_400_000)) rollout = { state: 'config_unavailable' };
  else if (rollout.state === 'assigned' && !known) rollout = { ...rollout, state: 'device_unknown' };
  if (!postCampaign && !['config_unavailable', 'remote_off', 'local_off'].includes(rollout.state)) rollout = { ...rollout, state: 'entry_ineligible' };
  const aa = postCampaign && known && rollout.state === 'assigned';
  return {
    experiment_id: pricingExperimentId,
    experiment_phase: aa ? 'aa' : 'baseline',
    experiment_arm: aa ? arm : 'control',
    hook_id: input.hookId,
    pricing_surface: entrySurface(input),
    pricing_campaign_state: closedValue<PricingCampaignState>(input.campaignState, pricingCampaignStates, 'unknown'),
    entry_id: input.entryId,
    entry_occurred_at: input.occurredAt,
    ...(permanent(input) ? {
      pricing_rollout_state: rollout.state, pricing_device_known: known,
      ...(rollout.generation === undefined ? {} : { pricing_rollout_generation: rollout.generation }),
      ...(rollout.revision === undefined ? {} : { pricing_rollout_revision: rollout.revision }),
    } : {}),
  } as const;
}

const rolloutControllers = new WeakMap<OmTracking, Map<string, PricingRollout>>();
function controllerFor(tracking: OmTracking, directory: string, mode: DeploymentMode): PricingRollout | undefined {
  if (process.env.NODE_TEST_CONTEXT || process.env.NODE_ENV === 'test') return;
  const enabled = () => tracking.enabled() && localOpenGame({ product: currentProductId(), mode, env: process.env })
    && !pricingExperimentLocallyDisabled(process.env);
  if (!enabled()) return;
  let controllers = rolloutControllers.get(tracking);
  if (!controllers) { controllers = new Map(); rolloutControllers.set(tracking, controllers); }
  let controller = controllers.get(directory);
  if (!controller) {
    controller = localPricingRollout(directory, enabled);
    controllers.set(directory, controller);
  }
  return controller;
}

// Warm the lease before the first entry, without delaying startup or sending device data.
export function primePricingRollout(tracking: OmTracking | undefined, directory: string, mode: DeploymentMode) {
  try { if (tracking) controllerFor(tracking, directory, mode)?.start(); } catch { /* fail closed */ }
}

export function stopPricingRollout(tracking: OmTracking | undefined, directory: string) {
  if (tracking) rolloutControllers.get(tracking)?.get(directory)?.stop();
}

// The local server binds the fixed production controller, device reader and clock.
// A separate binding allows deterministic signed-config integration tests without a network request.
export function createPricingEntryTracker(runtime: {
  controller: typeof controllerFor;
  now: () => Date;
  device: () => Promise<DeviceIdentity>;
}) {
  // Independent of navigation and authorization. The existing tracking sender attaches device_id;
  // AMR receipts retain the product-prefixed entry_id as the cross-service join key.
  return async function trackPricingEntry(
    tracking: OmTracking | undefined, state: AccountSummary['state'], params: URLSearchParams, dnt: boolean, mode: DeploymentMode, directory?: string,
  ) {
    if (dnt || !tracking?.enabled()) return;
    const single = (key: string) => params.getAll(key).length === 1 ? params.get(key) : null;
    const input: PricingEntry = {
      product: currentProductId(), env: process.env, state, mode,
      hookId: single('pricing_hook_id'), entryId: single('pricing_entry_id'),
      surface: single('pricing_surface'), campaignState: single('pricing_campaign_state'),
    };
    if (!eligible(input)) return;
    const occurredAt = runtime.now().toISOString();
    // Capture availability at the actual read; a later successful poll cannot retroactively enroll this click.
    const controller = directory && permanent(input) && !pricingExperimentLocallyDisabled(input.env)
      ? runtime.controller(tracking, directory, mode) : undefined;
    const snapshot = controller?.snapshot();
    controller?.start();
    const device = await runtime.device();
    let rollout = controller && snapshot ? await controller.decision(snapshot, Date.parse(occurredAt), device) : undefined;
    if (rollout?.state === 'assigned' && snapshot && !controller?.stillCurrent(snapshot)) rollout = { state: 'config_unavailable' };
    const fields = pricingEntryFields({ ...input, occurredAt, device, rollout });
    if (fields) tracking.track('pricing_entry_attribution', fields, undefined, 'mcp');
  };
}

export const trackPricingEntry = createPricingEntryTracker({ controller: controllerFor, now: () => new Date(), device: loadDeviceIdentity });
