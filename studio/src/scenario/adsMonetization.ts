import {
  hasEntitlementModalListeners,
  isCloudWebMode,
  openEntitlementModal,
  type EntitlementHookId,
} from '../motion/entitlementModalBus';
import {
  handleMonetizationGateError,
  type MonetizationGateRequest,
} from '../motion/monetization/monetizationGateBus';

function currentReturnToPath(): string | undefined {
  if (typeof window === 'undefined') return undefined;
  return `${window.location.pathname}${window.location.search}${window.location.hash}` || '/studios/ads';
}

/** True when an error represents an expired or missing cloud session (HTTP 401 / auth code). */
function isAdsAuthRequiredError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const candidate = error as { status?: unknown; code?: unknown };
  if (candidate.status === 401) return true;
  const code = typeof candidate.code === 'string' ? candidate.code.trim().toLowerCase() : '';
  return (
    code === 'auth_required'
    || code === 'unauthenticated'
    || code === 'unauthorized'
    || code === 'sign_in_required'
    || code === 'session_expired'
  );
}

/**
 * Opens the cloud guest sign-in modal attributed to Marketing Studio (`studioId: 'ads'`).
 * Returns false when no entitlement modal listener is mounted (e.g. isolated unit tests).
 */
export function requestAdsGuestSignIn(options: {
  hookId?: EntitlementHookId;
  sceneId?: string;
  templateId?: string;
  modality?: 'image' | 'video' | 'audio';
  onSignedIn?: () => void | Promise<unknown>;
} = {}): boolean {
  if (!hasEntitlementModalListeners()) return false;
  openEntitlementModal({
    mode: 'guest',
    hookId: options.hookId ?? 'studio_generate',
    returnTo: currentReturnToPath(),
    preferPopup: true,
    attribution: {
      studioId: 'ads',
      ...(options.sceneId ? { sceneId: options.sceneId } : {}),
      ...(options.templateId ? { templateId: options.templateId } : {}),
      ...(options.modality ? { modality: options.modality } : {}),
    },
    ...(options.onSignedIn
      ? {
          onAuthSuccess: async () => {
            await options.onSignedIn?.();
          },
        }
      : {}),
  });
  return true;
}

/**
 * Handles HTTP 401 / 402 / 403 auth and monetization gate errors in Marketing Studio.
 * Returns true when an auth or monetization modal was opened to guide recovery.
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
  if (isAdsAuthRequiredError(error) && isCloudWebMode()) {
    return requestAdsGuestSignIn({
      hookId: 'session_expired_401',
      sceneId: options.sceneId,
      modality: options.modality && options.modality !== 'all' ? options.modality : undefined,
      onSignedIn: options.onRetry,
    });
  }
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
