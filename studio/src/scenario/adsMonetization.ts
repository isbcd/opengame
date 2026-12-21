import {
  handleMonetizationGateError,
  type MonetizationGateRequest,
} from '../motion/monetization/monetizationGateBus';

/**
 * Handles HTTP 402 / 403 monetization gate errors in Marketing Studio
 * (balance, plan, quota, concurrency) and opens `MonetizationGateModal` with `studioId: 'ads'`.
 */
export function handleAdsMonetizationError(
  error: unknown,
  options: {
    sceneId?: string;
    modality?: MonetizationGateRequest['modality'];
    provider?: string | null;
    openModal?: boolean;
    onRetry?: () => void | Promise<unknown>;
  } = {},
): boolean {
  const gate = handleMonetizationGateError(
    error,
    {
      pageName: 'creative_studio',
      studioId: 'ads',
      modality: options.modality ?? 'all',
      provider: options.provider,
      onRecovered: options.onRetry,
    },
    { openModal: options.openModal },
  );
  return Boolean(gate);
}
