import type { GenerationJob, Modality } from './gateway.ts';
import { classifyMonetizationGateError, type MonetizationGateClassification } from './monetization-gate.ts';

export type FailureCardHookId =
  | 'failure_card_tier_upgrade'
  | 'failure_card_concurrency'
  | 'studio_res_gate'
  | 'failure_card_billing_attention'
  | 'failure_card_topup';

export function readGenerationJobErrorCode(job: Pick<GenerationJob, 'errorCode' | 'result'>): string | undefined {
  if (typeof job.errorCode === 'string' && job.errorCode.trim()) return job.errorCode.trim().toLowerCase();
  const err = job.result && typeof job.result === 'object' && !Array.isArray(job.result)
    ? (job.result as { error?: unknown }).error
    : undefined;
  if (err && typeof err === 'object' && !Array.isArray(err)) {
    const code = (err as { code?: unknown }).code;
    if (typeof code === 'string' && code.trim()) return code.trim().toLowerCase();
  }
  return undefined;
}

function resolveFailureCardHookId(
  gate: Pick<MonetizationGateClassification, 'kind' | 'reason'>,
): FailureCardHookId {
  if (gate.reason === 'quota_exceeded' || gate.kind === 'plan') return 'failure_card_tier_upgrade';
  if (gate.kind === 'concurrency') return 'failure_card_concurrency';
  if (gate.kind === 'resolution') return 'studio_res_gate';
  return gate.reason === 'billing_past_due' ? 'failure_card_billing_attention' : 'failure_card_topup';
}

export function classifyFailureCardGate(
  job: Pick<GenerationJob, 'state' | 'error' | 'errorCode' | 'result' | 'modality' | 'model'>,
  fallbackModality: Modality = 'image',
): { classified: MonetizationGateClassification; modality: Modality; hookId: FailureCardHookId } | null {
  if (job.state !== 'failed') return null;
  const modality: Modality =
    job.modality === 'image' || job.modality === 'video' || job.modality === 'audio'
      ? job.modality
      : fallbackModality;
  const code = readGenerationJobErrorCode(job);
  const classified = classifyMonetizationGateError(
    { code, message: !code || code === 'rate_limited' ? job.error : undefined },
    { provider: job.model.provider },
  );
  if (!classified) return null;
  return { classified, modality, hookId: resolveFailureCardHookId(classified) };
}
