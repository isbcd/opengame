// Dry run only: prove the owner-held signer matches the consumer pin using an inert off document.
import { createPrivateKey, sign } from 'node:crypto';
import { pricingConfigPublicKey } from '../../shared/pricing-rollout.ts';
import { authenticateConfig } from '../../shared/pricing-rollout-contract.ts';
import { pricingExperimentId } from '../../shared/pricing-experiment.ts';
import { YEAR_END_ENDS_AT } from '../../shared/year-end-campaign.ts';

try {
  const key = createPrivateKey(process.env.OPENGAME_PRICING_CONFIG_ED25519_PRIVATE_KEY ?? '');
  const iso = time => new Date(time).toISOString();
  const now = Date.now(), day = 86_400_000;
  const bytes = Buffer.from(JSON.stringify({
    experiment_id: pricingExperimentId, phase: 'off', allowed_commits: [], rollout_basis_points: 0,
    generation: 1, revision: 1, enrollment_start_at: iso(YEAR_END_ENDS_AT),
    enrollment_end_at: iso(YEAR_END_ENDS_AT + 7 * day), observation_end_at: iso(YEAR_END_ENDS_AT + 14 * day + 15 * 60_000),
    issued_at: iso(now), expires_at: iso(now + 5 * 60_000),
  }));
  const envelope = JSON.stringify({ payload: bytes.toString('base64url'), signature: sign(null, bytes, key).toString('base64url') });
  if (authenticateConfig(envelope, pricingConfigPublicKey).fields.phase !== 'off') throw new Error('not off');
  console.log('Pricing off signing fixture verified locally; nothing published.');
} catch {
  console.error('Pricing off signing fixture failed.');
  process.exitCode = 1;
}
