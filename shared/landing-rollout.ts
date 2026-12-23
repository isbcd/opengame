export const LANDING_FLOW = 'landing-prompt-to-studio';
export const LANDING_REASONS = ['included', 'full', 'bucket'] as const;

export function parseLandingRollout(raw: unknown) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
  const { flowId, operationRef, variant, reason, revision, autoSend } = raw as Record<string, unknown>;
  if (flowId !== LANDING_FLOW || variant !== 'new' ||
      typeof operationRef !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(operationRef) ||
      !LANDING_REASONS.some(value => value === reason) ||
      !(revision === null || (typeof revision === 'string' && /^\d{1,40}$/.test(revision)))) return;
  return { flowId, operationRef: operationRef.toLowerCase(), variant, reason: reason as typeof LANDING_REASONS[number],
    revision, autoSend: autoSend === true } as const;
}
