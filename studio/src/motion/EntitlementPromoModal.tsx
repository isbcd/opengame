import { motionLaneEnabled } from '../utils/motionLane';
import { dispatchPrivateAccountChanged } from './swrCache';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Button } from 'open-design-ui/button';
import { StudioToastViewport } from '../components/StudioToastViewport';
import { useToast } from '../hooks/useToast';
import { useI18n } from '../i18n/I18n';
import { isDesktopApp } from '../utils/platformHost';
import { isEmbeddedAuthEnabled } from '../utils/cloudRuntime';
import { EmbeddedLoginModal } from './EmbeddedLoginModal';
import { buildLoginUrl, probeHostedAccountAfterSignIn, syncHostedAccountAfterSignIn } from './AccountSettings';
import { clearAuthPendingDraft, saveAuthPendingDraft, type AuthPendingDraft } from './authRecoveryStore';
import { newCampaignEntryId } from './campaignAttribution';
import {
  entitlementAttributionFields,
  type EntitlementAttributionContext,
  type EntitlementHookId,
  type EntitlementModalMode,
} from './entitlementModalBus';
import { templateTrackingIds } from './entitlementAttribution';
import { openPlanGate } from './monetization/monetizationGateBus';
import { createAuthPopupAttemptId, openAuthPopup } from './popupAuth';
import { trackMotion } from './tracking';
import { trackV2ElementClicked } from './trackingV2';
import { useV2RouteContext } from '../router/V2RouteContext';
import { normalizeHookId } from '../../../tracking/v2/contract.ts';
import { publicUrl } from '../utils/publicBase';

export interface EntitlementPromoModalProps {
  open: boolean;
  mode: EntitlementModalMode;
  hookId: EntitlementHookId;
  entryId?: string;
  attribution?: EntitlementAttributionContext;
  returnTo?: string;
  preferPopup?: boolean;
  draftPreserved?: boolean;
  pendingRedirectDraft?: Omit<AuthPendingDraft, 'returnTo' | 'idempotencyKey' | 'savedAt' | 'homeDraftSnapshot'>;
  onBeforeAuthRedirect?: () => void;
  onAuthSuccess?: () => void | Promise<void>;
  onCompleted?: () => void;
  onClose: () => void;
}

/**
 * Retired the full-screen EntitlementPromoView marketing modal:
 * - Guest mode with embedded auth enabled renders `EmbeddedLoginModal`.
 * - Guest mode without embedded auth starts sign-in directly (popup when `preferPopup`, else redirect)
 *   without an intermediate marketing interstitial.
 * - Upgrade mode delegates directly to the unified `MonetizationGateModal` (`openPlanGate`).
 */
export function EntitlementPromoModal(props: EntitlementPromoModalProps) {
  if (props.mode === 'guest' && isEmbeddedAuthEnabled() && !isDesktopApp()) return <EmbeddedLoginModal {...props} />;
  return <DirectEntitlementHandoff {...props} />;
}

function DirectEntitlementHandoff({
  open,
  mode,
  hookId,
  entryId: initialEntryId,
  attribution,
  returnTo,
  preferPopup = false,
  pendingRedirectDraft,
  onBeforeAuthRedirect,
  onAuthSuccess,
  onCompleted,
  onClose,
}: EntitlementPromoModalProps) {
  const { t } = useI18n();
  const routeCtx = useV2RouteContext({ page: 'studio' });
  const toast = useToast();
  const mountedRef = useRef(true);
  const startedKeyRef = useRef<string | null>(null);
  const signInCommittedRef = useRef(false);
  const activeAttemptIdRef = useRef<string | null>(null);
  const activePopupAbortRef = useRef<AbortController | null>(null);
  const [fallbackEntryId] = useState(() => initialEntryId ?? newCampaignEntryId());
  const entryId = initialEntryId ?? fallbackEntryId;
  const [redirecting, setRedirecting] = useState(false);

  const attrFields = entitlementAttributionFields(attribution);

  useEffect(() => {
    mountedRef.current = true;
    const restore = (event: PageTransitionEvent) => {
      if (event.persisted) setRedirecting(false);
    };
    window.addEventListener('pageshow', restore);
    return () => {
      mountedRef.current = false;
      activeAttemptIdRef.current = null;
      activePopupAbortRef.current?.abort();
      activePopupAbortRef.current = null;
      window.removeEventListener('pageshow', restore);
    };
  }, []);

  useEffect(() => {
    if (!redirecting) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      setRedirecting(false);
      onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [redirecting, onClose]);

  useLayoutEffect(() => {
    if (!open) {
      startedKeyRef.current = null;
      setRedirecting(false);
      return;
    }
    const runKey = `${mode}:${hookId}:${entryId}`;
    if (startedKeyRef.current === runKey) return;
    startedKeyRef.current = runKey;

    if (mode !== 'guest') {
      openPlanGate({
        reason: 'plan_not_included',
        hookId,
        entryId,
        ...(attribution?.studioId ? { studioId: attribution.studioId } : {}),
        ...(attribution?.modality ? { modality: attribution.modality } : {}),
        ...(attribution?.gameId ? { gameId: attribution.gameId } : {}),
        ...(attribution?.templateId ? { templateId: attribution.templateId } : {}),
        ...(attribution?.hubId ? { hubId: attribution.hubId } : {}),
        ...(attribution?.skillId ? { skillId: attribution.skillId } : {}),
        ...(attribution?.subGate ? { subGate: attribution.subGate } : {}),
      });
      onClose();
      return;
    }

    void trackMotion('ui_click', {
      page_name: 'studio',
      area: 'entitlement_modal',
      element: 'sign_in',
      hook_id: hookId,
      entry_id: entryId,
      ...attrFields,
    });
    trackV2ElementClicked(
      {
        page: routeCtx.page,
        ...(routeCtx.scene ? { scene: routeCtx.scene } : {}),
        area: 'entitlement_gate',
        element: 'sign_in',
        hook_id: normalizeHookId(hookId),
        entry_id: entryId,
        ...templateTrackingIds(attribution),
      },
      { studio: attribution?.studioId ?? routeCtx.studio },
    );

    const redirectForSignIn = (url: string) => {
      setRedirecting(true);
      try {
        window.location.assign(publicUrl(url));
      } catch {
        setRedirecting(false);
        toast.showToast(t('Sign-in failed. Please try again or choose another sign-in method.'), 'error');
        onClose();
      }
    };

    const fullPageUrl = buildLoginUrl(returnTo, { hookId, entryId });
    if (preferPopup && !isDesktopApp()) {
      const attemptId = createAuthPopupAttemptId();
      activePopupAbortRef.current?.abort();
      const controller = new AbortController();
      activePopupAbortRef.current = controller;
      activeAttemptIdRef.current = attemptId;
      let sessionAnnounced = false;
      let sessionVerified = false;
      let sessionProbe: Promise<boolean> | undefined;
      const announceSession = () => {
        if (sessionAnnounced) return;
        sessionAnnounced = true;
        clearAuthPendingDraft();
        dispatchPrivateAccountChanged(false, motionLaneEnabled());
      };
      const popupUrl = buildLoginUrl(returnTo, { hookId, entryId, popup: true, popupAttemptId: attemptId });
      void openAuthPopup(popupUrl, {
        attemptId,
        signal: controller.signal,
        verifySessionOnClose: () => {
          const probe = (async () => {
            const ok = Boolean(await probeHostedAccountAfterSignIn());
            sessionVerified ||= ok;
            if (ok && (!mountedRef.current || activeAttemptIdRef.current !== attemptId)) announceSession();
            return ok;
          })();
          sessionProbe = probe;
          return probe.finally(() => {
            if (sessionProbe === probe) sessionProbe = undefined;
          });
        },
        onPopupDisconnected: () => {
          if (mountedRef.current && activeAttemptIdRef.current === attemptId && !signInCommittedRef.current) {
            onClose();
          }
        },
      }).then(async outcome => {
        if (activePopupAbortRef.current === controller) activePopupAbortRef.current = null;
        if (outcome.kind === 'blocked') {
          if (!mountedRef.current || activeAttemptIdRef.current !== attemptId) return;
          activeAttemptIdRef.current = null;
          if (pendingRedirectDraft) {
            saveAuthPendingDraft({ ...pendingRedirectDraft, returnTo, autoResume: true });
          }
          onBeforeAuthRedirect?.();
          redirectForSignIn(fullPageUrl);
          return;
        }
        if (outcome.kind === 'success') {
          const ownsIntent = mountedRef.current && activeAttemptIdRef.current === attemptId;
          if (ownsIntent) {
            signInCommittedRef.current = true;
          }
          const probed = sessionProbe ? await sessionProbe.catch(() => false) : false;
          const account = outcome.verifiedViaSession || probed || sessionVerified || Boolean(await syncHostedAccountAfterSignIn());
          if (!account) {
            if (ownsIntent) {
              signInCommittedRef.current = false;
              activeAttemptIdRef.current = null;
              toast.showToast(t('Sign-in failed. Please try again or choose another sign-in method.'), 'error');
              onClose();
            }
            return;
          }
          announceSession();
          if (ownsIntent) {
            try {
              await onAuthSuccess?.();
            } catch {
              // Callers handle their own errors; still close cleanly.
            }
          }
          if (!mountedRef.current || activeAttemptIdRef.current !== attemptId) return;
          activeAttemptIdRef.current = null;
          (onCompleted ?? onClose)();
          return;
        }
        if (!mountedRef.current || activeAttemptIdRef.current !== attemptId) return;
        activeAttemptIdRef.current = null;
        if (outcome.kind === 'timeout') {
          toast.showToast(t('Sign-in timed out. Please try again.'), 'error');
        }
        onClose();
      });
      return;
    }

    if (pendingRedirectDraft) {
      saveAuthPendingDraft({ ...pendingRedirectDraft, returnTo, autoResume: true });
    }
    onBeforeAuthRedirect?.();
    redirectForSignIn(fullPageUrl);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, mode, hookId, entryId]);

  if (!open) return null;

  return (
    <>
      <StudioToastViewport toasts={toast.toasts} dismissToast={toast.dismissToast} />
      {redirecting && (
        <div className="motion-loading" data-full-page data-fixed role="status" aria-live="polite">
          <span className="motion-loading-mark" role="progressbar" aria-label={t('Continuing to sign in…')} />
          <span className="motion-loading-label">{t('Continuing to sign in…')}</span>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => {
              setRedirecting(false);
              onClose();
            }}
          >
            {t('Cancel')}
          </Button>
        </div>
      )}
    </>
  );
}
