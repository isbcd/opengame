/**
 * Native TV Studio staged quote confirmation card rendered inside SuperAgent turns (OPEND-8429).
 *
 * Uses the shared borderless tonal approval recipe (`.om-sa-approval`) and shared `Button`
 * control. Confirms directly against the same-origin OpenTV endpoint, which immediately
 * dispatches the quoted canvas nodes and streams live progress to the right-side canvas.
 */
import { Button } from 'open-design-ui/button';
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import type { AccountSummary } from '../../../shared/provider-directory';
import { normalizeHookId } from '../../../tracking/v2/contract.ts';
import { useI18n } from '../i18n/I18n';
import { useAccountSummary, type CloudAccountSummary } from '../motion/AccountSettings';
import { newCampaignEntryId, useBlackFridayActive } from '../motion/campaignAttribution';
import {
  getHostedSubscriptionAccount,
  notifyEntitlementStateChanged,
  resolveWorkspaceBillingNotice,
} from '../motion/monetization/monetizationGateBus';
import {
  reportEntitlementGateClick,
  reportEntitlementGateView,
  reportEntitlementRefresh,
} from '../motion/pageTracking';
import { trackV2ElementClicked, trackV2ElementViewed } from '../motion/trackingV2';
import { yearEndFields } from '../motion/yearEndTracking';
import { useV2RouteContext } from '../router/V2RouteContext';
import { BalanceGateActionCard } from './BalanceGateActionCard';
import {
  confirmTvStageQuote,
  fetchTvQuoteConfirmationStatus,
  formatTvQuoteNodeLabel,
  inspectTvStageQuoteLiveState,
  isPartialTvStageQuote,
  isTvQuoteConfirmedCached,
  refreshTvStageQuote,
  resolveTvQuoteWorkspaceId,
  type TvQuoteConfirmErrorKind,
  type TvStageQuoteCardData,
} from './tvStageQuote';
import { RiAlertLine, RiCheckLine, RiClapperboardLine, RiCloseLine, RiRefreshLine } from 'open-design-ui/icons';

export const TV_QUOTE_CREDITS_PER_USD = 10_000;

const FAST_POLL_INTERVAL_MS = 5_000;
const SLOW_POLL_INTERVAL_MS = 15_000;
const FAST_POLL_ATTEMPTS = 36;
const MAX_VISIBLE_POLL_ATTEMPTS = FAST_POLL_ATTEMPTS + 108;
const RETURN_CHECK_DEBOUNCE_MS = 1_500;
const TV_QUOTE_STUDIO_ID = 'tv';
const TV_QUOTE_E07_HOOK_ID = 'failure_card_topup' as const;

export function estimateTvQuoteCostUsd(baselineCost: string): number | null {
  const credits = Number(baselineCost);
  if (!Number.isFinite(credits) || credits < 0) return null;
  return credits / TV_QUOTE_CREDITS_PER_USD;
}

function parseBalanceUsd(balance: string | number | null | undefined): number | null {
  if (typeof balance === 'number') return Number.isFinite(balance) ? balance : null;
  if (typeof balance !== 'string' || balance.trim() === '') return null;
  const num = Number(balance);
  return Number.isFinite(num) ? num : null;
}

function isUpdatedBalanceSufficient(
  updated: AccountSummary | null | undefined,
  estimatedCostUsd: number | null,
  baselineUsd: number | null,
): boolean {
  if (!updated || updated.state !== 'signed-in' || updated.billingUnavailable) return false;
  const nextBalance = parseBalanceUsd(updated.balance);
  if (nextBalance === null) return false;
  if (estimatedCostUsd !== null && estimatedCostUsd > 0) {
    if (nextBalance < estimatedCostUsd) return false;
    if (baselineUsd !== null && baselineUsd >= estimatedCostUsd) {
      return nextBalance > baselineUsd;
    }
    return true;
  }
  return baselineUsd !== null ? nextBalance > baselineUsd : nextBalance > 0;
}

export interface TvStageQuoteFocusPayload {
  projectId: string;
  canvasId: string;
  nodeIds: string[];
  artifactId?: string;
}

export interface TvStageQuoteCardProps {
  card: TvStageQuoteCardData;
  isLatest?: boolean;
  continueDisabled?: boolean;
  onOpenArtifactId?: (artifactId: string) => void;
  onFocusTvCanvasNodes?: (payload: TvStageQuoteFocusPayload) => void;
  onContinueTvWorkflow?: (prompt: string) => void;
  onNotify?: (message: string, tone?: 'info' | 'error') => void;
}

type CardState = 'ready' | 'confirming' | 'confirmed' | 'covered' | 'dismissed';

const STAGE_LABEL_KEYS: Record<string, string> = {
  casting: 'Casting',
  keyframes: 'Keyframes',
  production: 'Production',
  video: 'Production',
  audio: 'Audio',
  stitch: 'Final stitch',
  retake: 'Retake',
};

function formatCreditCount(raw: string, formatNumber: (n: number) => string): string {
  const num = Number(raw);
  return Number.isSafeInteger(num) ? formatNumber(num) : raw;
}

export function TvStageQuoteCard(props: TvStageQuoteCardProps) {
  const { account, refresh } = useAccountSummary();
  const accountWorkspaceId = account?.activeWorkspace?.externalWorkspaceId ?? account?.activeWorkspace?.id ?? null;
  const workspaceId = resolveTvQuoteWorkspaceId(props.card, accountWorkspaceId);
  // A timeline update can recreate a card without changing the signed quote.
  return <TvStageQuoteSession key={JSON.stringify([workspaceId, props.card.quoteId])} {...props}
    workspaceId={workspaceId} account={account} refresh={refresh} />;
}

function TvStageQuoteSession({
  workspaceId, account, refresh,
  card,
  isLatest = false,
  continueDisabled = false,
  onOpenArtifactId,
  onFocusTvCanvasNodes,
  onContinueTvWorkflow,
  onNotify,
}: TvStageQuoteCardProps & Pick<ReturnType<typeof useAccountSummary>, 'account' | 'refresh'> & { workspaceId?: string }) {
  const { t, formatNumber } = useI18n();
  const routeCtx = useV2RouteContext({ page: 'chat' });
  const campaign = useBlackFridayActive();
  const e07DescriptionId = useId();
  const [updatedCard, setActiveCard] = useState<TvStageQuoteCardData>();
  const activeCard = updatedCard ?? card;
  const [refreshing, setRefreshing] = useState(false);
  const [localState, setState] = useState<CardState>('ready');
  const state = card.alreadyExecutedInChat || isTvQuoteConfirmedCached(activeCard.quoteId, workspaceId)
    ? 'confirmed' : activeCard.allCovered ? 'covered' : localState;
  const [errorInfo, setErrorInfo] = useState<{ kind: TvQuoteConfirmErrorKind; message: string } | null>(null);
  const [balanceBlockedByConfirm, setBalanceBlockedByConfirm] = useState(false);
  const [entryId, setEntryId] = useState(newCampaignEntryId);
  const [checkoutOpened, setCheckoutOpened] = useState(false);
  const [polling, setPolling] = useState(false);
  const [pollCycle, setPollCycle] = useState(0);
  const [checkingBalance, setCheckingBalance] = useState(false);

  const mountedRef = useRef(true);
  const e07ReportedRef = useRef(false);
  const checkoutOpenedRef = useRef(false);
  const lastClickedEntryIdRef = useRef<string | null>(null);
  const checkInFlightRef = useRef(false);
  const lastReturnCheckAtRef = useRef(0);
  const pollAttemptsRef = useRef(0);
  const balanceBaselineRef = useRef<number | null>(null);
  const recoveryNotifiedRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    setBalanceBlockedByConfirm(false);
    setCheckoutOpened(false);
    setPolling(false);
    checkoutOpenedRef.current = false;
    e07ReportedRef.current = false;
    recoveryNotifiedRef.current = false;
    balanceBaselineRef.current = null;
  }, [card.id, card.quoteId, card.alreadyExecutedInChat, workspaceId]);

  const storedHostedAccount = getHostedSubscriptionAccount();
  const rawCloudAccount = account as CloudAccountSummary | null;
  const hostedAccount = useMemo(() => (
    rawCloudAccount
      ? {
          ...storedHostedAccount,
          ...rawCloudAccount,
          appUserId: rawCloudAccount.appUserId ?? storedHostedAccount?.appUserId,
          activeWorkspace: rawCloudAccount.activeWorkspace ?? storedHostedAccount?.activeWorkspace,
          authMode: rawCloudAccount.authMode ?? storedHostedAccount?.authMode,
        }
      : storedHostedAccount
  ), [rawCloudAccount, storedHostedAccount]);
  const billingNotice = resolveWorkspaceBillingNotice(hostedAccount);
  const isTeamMemberBillingCard = billingNotice.isTeamNonOwner;
  const isSignedInWithBilling = account?.state === 'signed-in' && !account.billingUnavailable;
  const balanceUsd = isSignedInWithBilling ? parseBalanceUsd(account.balance) : null;
  const estimatedCostUsd = useMemo(() => estimateTvQuoteCostUsd(activeCard.baselineCost), [activeCard.baselineCost]);
  const isConfirmed = state === 'confirmed';
  const isCovered = state === 'covered';
  const isSettled = isConfirmed || isCovered;
  const isPrecheckBalanceLow = Boolean(
    !isSettled
    && state !== 'dismissed'
    && estimatedCostUsd !== null
    && estimatedCostUsd > 0
    && balanceUsd !== null
    && balanceUsd < estimatedCostUsd,
  );
  const showE07 = !isSettled && state !== 'dismissed' && (isPrecheckBalanceLow || balanceBlockedByConfirm);

  const yearEnd = useMemo(
    () => yearEndFields('ye_12', { campaign }),
    [campaign],
  );

  // Verify live server confirmation state on mount for every visible card so historical cards
  // remain accurate across follow-up turns and page reloads, downgrading already-completed cards
  // (OPEND-8697) and proactively surfacing Refresh quote when the canvas changed (OPEND-8758).
  useEffect(() => {
    if (!activeCard.canConfirmInChat || !activeCard.quoteId || !workspaceId || state !== 'ready') return;
    let cancelled = false;
    void fetchTvQuoteConfirmationStatus(activeCard.quoteId, workspaceId).then(async (status) => {
      if (cancelled) return;
      if (status === 'confirmed') {
        setState('confirmed');
        setErrorInfo(null);
        setBalanceBlockedByConfirm(false);
        return;
      }
      if (status === 'unconfirmed' && activeCard.projectId && activeCard.canvasId) {
        const live = await inspectTvStageQuoteLiveState(activeCard, workspaceId);
        if (cancelled) return;
        if (live.kind === 'all_covered') {
          setState('covered');
          setErrorInfo(null);
          setBalanceBlockedByConfirm(false);
          return;
        }
        if (live.kind === 'revision_stale') {
          if (live.activeNodeIds.length > 0 || live.completedNodeIds.length > 0) {
            setActiveCard((prev) => ({
              ...(prev ?? card),
              activeNodeIds: live.activeNodeIds,
              completedNodeIds: live.completedNodeIds,
            }));
          }
          setErrorInfo({
            kind: 'expired_or_conflict',
            message: t('The canvas changed or this quote expired. Refresh the quote to continue.'),
          });
          return;
        }
        if (live.kind === 'ready' && (live.activeNodeIds.length > 0 || live.completedNodeIds.length > 0)) {
          setActiveCard((prev) => ({
            ...(prev ?? card),
            activeNodeIds: live.activeNodeIds,
            completedNodeIds: live.completedNodeIds,
          }));
        }
      }
    });
    return () => {
      cancelled = true;
    };
  }, [activeCard.canConfirmInChat, activeCard.canvasId, activeCard.expectedRevision, activeCard.projectId, activeCard.quoteId, state, t, workspaceId]);

  const handleBalanceRecovered = useCallback(() => {
    if (!mountedRef.current) return;
    setPolling(false);
    setCheckoutOpened(false);
    checkoutOpenedRef.current = false;
    setBalanceBlockedByConfirm(false);
    setErrorInfo(null);
    balanceBaselineRef.current = null;
    if (!recoveryNotifiedRef.current) {
      recoveryNotifiedRef.current = true;
      reportEntitlementRefresh(
        'creative_studio',
        TV_QUOTE_E07_HOOK_ID,
        lastClickedEntryIdRef.current ?? entryId,
        'success',
        true,
        { studio_id: TV_QUOTE_STUDIO_ID },
      );
      notifyEntitlementStateChanged();
    }
  }, [entryId]);

  // Reset E07 exposure latch when leaving E07 so a subsequent shortage reports a fresh exposure.
  useEffect(() => {
    if (!showE07) {
      e07ReportedRef.current = false;
      return;
    }
    recoveryNotifiedRef.current = false;
    if (e07ReportedRef.current || routeCtx.suppressed) return;
    e07ReportedRef.current = true;
    reportEntitlementGateView('creative_studio', TV_QUOTE_E07_HOOK_ID, {
      studio_id: TV_QUOTE_STUDIO_ID,
      entry_id: entryId,
      ...yearEnd,
    });
    trackV2ElementViewed(
      {
        page: 'chat',
        area: 'entitlement_gate',
        element: 'gate',
        hook_id: normalizeHookId(TV_QUOTE_E07_HOOK_ID),
        entry_id: entryId,
      },
      { studio: TV_QUOTE_STUDIO_ID },
    );
  }, [entryId, routeCtx.suppressed, showE07, yearEnd]);

  // React immediately if another part of the app refreshes the account summary to a sufficient balance.
  useEffect(() => {
    if (!showE07) return;
    if (isUpdatedBalanceSufficient(account, estimatedCostUsd, balanceBaselineRef.current)) {
      handleBalanceRecovered();
    }
  }, [account, estimatedCostUsd, handleBalanceRecovered, showE07]);

  const checkBalanceNow = useCallback(async (fromPoll = false) => {
    if (!showE07 || checkInFlightRef.current) return;
    checkInFlightRef.current = true;
    if (!fromPoll) setCheckingBalance(true);
    try {
      const updated = await refresh(true);
      if (!mountedRef.current) return;
      if (isUpdatedBalanceSufficient(updated, estimatedCostUsd, balanceBaselineRef.current)) {
        handleBalanceRecovered();
      }
    } catch {
      // fail-open: transient refresh errors leave the E07 card actionable so the user can retry or switch back again.
    } finally {
      checkInFlightRef.current = false;
      if (!fromPoll && mountedRef.current) setCheckingBalance(false);
    }
  }, [estimatedCostUsd, handleBalanceRecovered, refresh, showE07]);

  // Re-check balance whenever the user returns to this tab after topping up or upgrading.
  useEffect(() => {
    if (!showE07) return;
    const onReturn = () => {
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
      const now = Date.now();
      if (now - lastReturnCheckAtRef.current < RETURN_CHECK_DEBOUNCE_MS) return;
      lastReturnCheckAtRef.current = now;
      if (checkoutOpenedRef.current) {
        pollAttemptsRef.current = 0;
        setPolling(true);
        setPollCycle((cycle) => cycle + 1);
      }
      void checkBalanceNow(false);
    };
    window.addEventListener('focus', onReturn);
    document.addEventListener('visibilitychange', onReturn);
    return () => {
      window.removeEventListener('focus', onReturn);
      document.removeEventListener('visibilitychange', onReturn);
    };
  }, [checkBalanceNow, showE07]);

  // Bounded visible-tab polling after clicking Top up / More plans so Stripe settlement is picked up automatically.
  useEffect(() => {
    if (!showE07 || !polling) return;
    let cancelled = false;
    let timer: number | null = null;

    const clearTimer = () => {
      if (timer !== null) {
        window.clearTimeout(timer);
        timer = null;
      }
    };

    const scheduleNext = () => {
      if (cancelled || recoveryNotifiedRef.current || document.visibilityState !== 'visible') return;
      clearTimer();
      const delayMs = pollAttemptsRef.current < FAST_POLL_ATTEMPTS ? FAST_POLL_INTERVAL_MS : SLOW_POLL_INTERVAL_MS;
      timer = window.setTimeout(() => {
        timer = null;
        if (cancelled || recoveryNotifiedRef.current || document.visibilityState !== 'visible') return;
        pollAttemptsRef.current += 1;
        if (pollAttemptsRef.current > MAX_VISIBLE_POLL_ATTEMPTS) {
          setPolling(false);
          return;
        }
        void checkBalanceNow(true).finally(() => {
          if (!cancelled && !recoveryNotifiedRef.current && document.visibilityState === 'visible') {
            scheduleNext();
          }
        });
      }, delayMs);
    };

    const onVisibilityPause = () => {
      if (document.visibilityState !== 'visible') clearTimer();
    };

    document.addEventListener('visibilitychange', onVisibilityPause);
    scheduleNext();
    return () => {
      cancelled = true;
      document.removeEventListener('visibilitychange', onVisibilityPause);
      clearTimer();
    };
  }, [checkBalanceNow, pollCycle, polling, showE07]);

  const handleCheckoutOpened = useCallback((clickedId: string) => {
    lastClickedEntryIdRef.current = clickedId;
    checkoutOpenedRef.current = true;
    pollAttemptsRef.current = 0;
    setCheckoutOpened(true);
    setPolling(true);
    setPollCycle((cycle) => cycle + 1);
  }, []);

  const handleTeamCheckBalance = () => {
    const clickedId = entryId;
    lastClickedEntryIdRef.current = clickedId;
    reportEntitlementGateClick('creative_studio', 'open_pricing', TV_QUOTE_E07_HOOK_ID, {
      studio_id: TV_QUOTE_STUDIO_ID,
      entry_id: clickedId,
      ...yearEnd,
    });
    trackV2ElementClicked(
      {
        page: 'chat',
        area: 'entitlement_gate',
        element: 'recharge',
        hook_id: normalizeHookId(TV_QUOTE_E07_HOOK_ID),
        entry_id: clickedId,
      },
      { studio: TV_QUOTE_STUDIO_ID },
    );
    void checkBalanceNow(false);
  };

  const focusNodeIds = useMemo(() => {
    if (activeCard.nodeIds?.length) return activeCard.nodeIds;
    if (activeCard.nodeId) return [activeCard.nodeId];
    return activeCard.pricedNodeIds;
  }, [activeCard.nodeId, activeCard.nodeIds, activeCard.pricedNodeIds]);

  const creditsLabel = formatCreditCount(activeCard.baselineCost, formatNumber);
  const retakeCapNum = Number(activeCard.retakeCap);
  const hasRetakeCap = Number.isFinite(retakeCapNum) && retakeCapNum > 0;
  const retakeCapLabel = formatCreditCount(activeCard.retakeCap, formatNumber);
  const retakeCapPercent = activeCard.retakeCapPercent ?? 20;
  const stageKey = activeCard.stage ? STAGE_LABEL_KEYS[activeCard.stage.toLowerCase()] : undefined;
  const stageBadge = stageKey ? t(stageKey) : undefined;
  const nodeCount = focusNodeIds.length;
  const isPartial = isPartialTvStageQuote(activeCard);
  const totalCanvasNodes = typeof activeCard.totalCanvasNodeCount === 'number' && activeCard.totalCanvasNodeCount > nodeCount
    ? activeCard.totalCanvasNodeCount
    : undefined;
  const remainingNodes = typeof activeCard.remainingUnfinishedNodeCount === 'number'
    ? activeCard.remainingUnfinishedNodeCount
    : (totalCanvasNodes !== undefined ? Math.max(0, totalCanvasNodes - nodeCount) : undefined);
  const scopePill = isPartial
    ? (totalCanvasNodes !== undefined
      ? t('Partial stage · {count}/{total} nodes', { count: nodeCount, total: totalCanvasNodes })
      : t('Stage subset · {count} nodes', { count: nodeCount }))
    : (nodeCount > 0
      ? t('Full canvas · {count} nodes', { count: nodeCount })
      : t('Full canvas'));
  const targetBadge = stageBadge
    ? `${stageBadge} · ${totalCanvasNodes !== undefined ? t('{count}/{total} nodes', { count: nodeCount, total: totalCanvasNodes }) : t('{count} nodes', { count: nodeCount })}`
    : scopePill;
  const pricedNodeDisplayNames = useMemo(
    () => activeCard.pricedNodeIds.map((id) => formatTvQuoteNodeLabel(id, activeCard.pricedNodeLabels)),
    [activeCard.pricedNodeIds, activeCard.pricedNodeLabels],
  );
  const hasReadableLabels = useMemo(
    () => activeCard.pricedNodeIds.some((id) => Boolean(activeCard.pricedNodeLabels?.[id]?.trim())),
    [activeCard.pricedNodeIds, activeCard.pricedNodeLabels],
  );
  const inlineNodePreview = hasReadableLabels && pricedNodeDisplayNames.length > 0 && pricedNodeDisplayNames.length <= 3
    ? pricedNodeDisplayNames.join(' · ')
    : undefined;
  const activeOverlapCount = activeCard.activeNodeIds?.length ?? 0;
  const completedOverlapCount = activeCard.completedNodeIds?.length ?? 0;
  const overlapWarning = !isSettled && (activeOverlapCount > 0 || completedOverlapCount > 0)
    ? (activeOverlapCount > 0 && completedOverlapCount > 0
      ? t('Overlap warning: {active} node(s) are already running and {completed} are already completed. Confirming will regenerate and bill them again.', {
          active: activeOverlapCount,
          completed: completedOverlapCount,
        })
      : activeOverlapCount > 0
        ? t('Overlap warning: {active} node(s) are already running on this canvas. Confirming will run and bill them again.', {
            active: activeOverlapCount,
          })
        : t('Overlap warning: {completed} node(s) are already completed. Confirming will regenerate and bill them again.', {
            completed: completedOverlapCount,
          }))
    : undefined;

  if (state === 'dismissed') return null;

  if (showE07) {
    const footHint = checkingBalance || checkoutOpened
      ? t(checkingBalance ? 'Checking balance…' : 'After topping up, return here to continue.')
      : null;

    return (
      <BalanceGateActionCard
        descriptionId={e07DescriptionId}
        hookId={TV_QUOTE_E07_HOOK_ID}
        entryId={entryId}
        resolvedStudio={TV_QUOTE_STUDIO_ID}
        account={account}
        directLinks
        footHint={footHint}
        rootAttributes={{ 'data-tv-quote-e07': 'true' }}
        teamMember={isTeamMemberBillingCard ? {
          workspaceName: billingNotice.workspaceName,
          checking: checkingBalance,
          onCheckBalance: handleTeamCheckBalance,
          noticeTestId: 'tv-quote-contact-owner',
          checkButtonTestId: 'tv-quote-check-balance',
        } : undefined}
        onCheckoutOpened={handleCheckoutOpened}
        onRotateEntryId={() => setEntryId(newCampaignEntryId())}
      />
    );
  }

  const focusCanvas = () => {
    if (activeCard.projectId && onFocusTvCanvasNodes) {
      onFocusTvCanvasNodes({
        projectId: activeCard.projectId,
        canvasId: activeCard.canvasId,
        nodeIds: focusNodeIds,
        artifactId: activeCard.canvasArtifactId,
      });
      return;
    }
    if (activeCard.canvasArtifactId && onOpenArtifactId) {
      onOpenArtifactId(activeCard.canvasArtifactId);
    }
  };

  const handleConfirm = async () => {
    if (!workspaceId || state !== 'ready' || !activeCard.canConfirmInChat || refreshing) return;
    setState('confirming');
    setErrorInfo(null);
    const result = await confirmTvStageQuote(activeCard, workspaceId);
    if (result.ok) {
      setState('confirmed');
      onNotify?.(t('TV canvas stage confirmed and running on the right canvas.'), 'info');
      focusCanvas();
      return;
    }
    setState('ready');
    if (result.kind === 'balance') {
      balanceBaselineRef.current = balanceUsd;
      setBalanceBlockedByConfirm(true);
      setErrorInfo(null);
      return;
    }
    if (result.kind === 'expired_or_conflict') {
      setErrorInfo({
        kind: 'expired_or_conflict',
        message: t('The canvas changed or this quote expired. Refresh the quote to continue.'),
      });
      return;
    }
    if (result.kind === 'auth') {
      setErrorInfo({
        kind: 'auth',
        message: t('Sign in or check workspace write permission before confirming this stage.'),
      });
      return;
    }
    setErrorInfo({
      kind: 'generic',
      message: result.message || t('Could not confirm this TV canvas quote. Please try again.'),
    });
  };

  const handleRefreshQuote = async () => {
    if (!workspaceId || refreshing || state === 'confirming' || state === 'confirmed' || state === 'covered') return;
    setRefreshing(true);
    const result = await refreshTvStageQuote(activeCard, workspaceId);
    setRefreshing(false);
    if (result.ok) {
      setActiveCard(result.card);
      setErrorInfo(null);
      if (result.card.allCovered) {
        setState('covered');
        setBalanceBlockedByConfirm(false);
        return;
      }
      setState('ready');
      onNotify?.(t('Quote refreshed with latest canvas state. Review credits and confirm.'), 'info');
      return;
    }
    if (result.kind === 'auth') {
      setErrorInfo({
        kind: 'auth',
        message: t('Sign in or check workspace write permission before confirming this stage.'),
      });
      return;
    }
    setErrorInfo({
      kind: result.kind,
      message: result.message || t('Could not refresh this TV canvas quote. Ask Super Agent to re-quote.'),
    });
  };

  const heading = isCovered
    ? t('TV canvas stage already covered')
    : isConfirmed
      ? t('TV canvas stage running')
      : t('Confirm TV canvas stage');
  const summaryText = isCovered
    ? t('All nodes in this quote are already running or completed on the canvas. No need to confirm again.')
    : isConfirmed
    ? (isPartial
      ? (remainingNodes !== undefined && remainingNodes > 0
        ? t('Confirmed {count} of {total} nodes ({credits} credits). Watch progress on the right TV canvas; {remaining} remaining workflow nodes have not started yet.', {
            count: nodeCount,
            total: totalCanvasNodes ?? (nodeCount + remainingNodes),
            credits: creditsLabel,
            remaining: remainingNodes,
          })
        : remainingNodes === 0
          ? t('Confirmed {count} nodes ({credits} credits). All remaining workflow nodes on this canvas are now running or completed.', {
              count: nodeCount,
              credits: creditsLabel,
            })
          : t('Confirmed {count} nodes in this stage ({credits} credits). Remaining workflow nodes on the canvas have not started yet; once happy, continue below.', {
              count: nodeCount,
              credits: creditsLabel,
            }))
      : t('Confirmed ({credits} credits). Follow live node progress directly on the right TV canvas.', { credits: creditsLabel }))
    : activeCard.canConfirmInChat
      ? (isPartial && totalCanvasNodes !== undefined
        ? (remainingNodes === 0
          ? (hasRetakeCap
            ? t('Base estimate {credits} credits for the remaining {count}/{total} nodes (+ up to {retakeCapPercent}% / {retakeCap} credits separate retake reserve). Confirmed nodes start running directly on the right canvas.', {
                credits: creditsLabel,
                count: nodeCount,
                total: totalCanvasNodes,
                retakeCapPercent,
                retakeCap: retakeCapLabel,
              })
            : t('Base estimate {credits} credits for the remaining {count}/{total} nodes (+ up to {retakeCapPercent}% separate retake reserve). Confirmed nodes start running directly on the right canvas.', {
                credits: creditsLabel,
                count: nodeCount,
                total: totalCanvasNodes,
                retakeCapPercent,
              }))
          : (hasRetakeCap
            ? t('Base estimate {credits} credits for this stage only ({count}/{total} nodes; + up to {retakeCapPercent}% / {retakeCap} credits separate retake reserve). Remaining nodes will wait until you continue.', {
                credits: creditsLabel,
                count: nodeCount,
                total: totalCanvasNodes,
                retakeCapPercent,
                retakeCap: retakeCapLabel,
              })
            : t('Base estimate {credits} credits for this stage only ({count}/{total} nodes; + up to {retakeCapPercent}% separate retake reserve). Remaining nodes will wait until you continue.', {
                credits: creditsLabel,
                count: nodeCount,
                total: totalCanvasNodes,
                retakeCapPercent,
              })))
        : (hasRetakeCap
          ? t('Base estimate {credits} credits (+ up to {retakeCapPercent}% / {retakeCap} credits separate retake reserve). Confirmed nodes start running directly on the right canvas.', {
              credits: creditsLabel,
              retakeCapPercent,
              retakeCap: retakeCapLabel,
            })
          : t('Base estimate {credits} credits (+ up to {retakeCapPercent}% separate retake reserve). Confirmed nodes start running directly on the right canvas.', {
              credits: creditsLabel,
              retakeCapPercent,
            })))
      : (hasRetakeCap
        ? t('Base estimate of {credits} credits, plus up to {retakeCap} credits for retakes.', { credits: creditsLabel, retakeCap: retakeCapLabel })
        : t('Base estimate of {credits} credits.', { credits: creditsLabel })) + ' ' +
          t('Open the TV canvas to review the full node list and confirm.');

  const showContinueRemaining = isPartial && remainingNodes !== 0 && isLatest && Boolean(onContinueTvWorkflow);

  const handleContinueRemaining = () => {
    if (!onContinueTvWorkflow || continueDisabled) return;
    onContinueTvWorkflow(
      t('The current TV canvas stage has started. Please check progress and quote/generate the remaining unfinished nodes in this workflow.'),
    );
  };

  return (
    <section
      className="om-sa-approval om-sa-tv-quote"
      data-tv-quote-state={isCovered ? 'covered' : isConfirmed ? 'confirmed' : errorInfo ? 'error' : 'ready'}
      aria-label={heading}
    >
      <div className="om-sa-approval-head">
        <span className="om-sa-approval-icon" data-kind={isSettled ? 'confirmed' : 'generation'}>
          {isSettled ? <RiCheckLine size={16} aria-hidden="true" /> : <RiClapperboardLine size={17} aria-hidden="true" />}
        </span>
        <div className="om-sa-approval-copy">
          <div className="om-sa-approval-title-row">
            <h3 className="om-sa-approval-title">{heading}</h3>
            <span className="om-sa-approval-target" title={targetBadge}>
              {targetBadge}
            </span>
          </div>
          <p className="om-sa-approval-summary">{summaryText}</p>
        </div>
      </div>

      {overlapWarning && !errorInfo && (
        <div className="om-sa-tv-quote-error" role="alert">
          <RiAlertLine size={14} aria-hidden="true" />
          <span>{overlapWarning}</span>
        </div>
      )}

      {!isSettled && errorInfo && (
        <div className="om-sa-tv-quote-error" role="alert">
          <RiAlertLine size={14} aria-hidden="true" />
          <span>{errorInfo.message}</span>
        </div>
      )}

      {activeCard.pricedNodeIds.length > 0 && (
        <details className="om-sa-approval-details">
          <summary className="om-sa-approval-details-toggle">
            <span>
              {inlineNodePreview
                ? t('Included nodes ({count}): {names}', { count: activeCard.pricedNodeIds.length, names: inlineNodePreview })
                : t('Included nodes ({count})', { count: activeCard.pricedNodeIds.length })}
            </span>
          </summary>
          <pre className="om-sa-approval-pre">{pricedNodeDisplayNames.join('\n')}</pre>
        </details>
      )}

      <div className="om-sa-approval-actions">
        {isSettled ? (
          <>
            {(activeCard.canvasArtifactId || (activeCard.projectId && onFocusTvCanvasNodes)) && (
              <Button
                variant="plain"
                type="button"
                className="om-sa-approval-btn"
                onClick={focusCanvas}
              >
                <span>{t('Focus on canvas')}</span>
              </Button>
            )}
            {isConfirmed && showContinueRemaining && (
              <Button
                variant="plain"
                type="button"
                className="om-sa-approval-btn"
                data-primary
                disabled={continueDisabled}
                onClick={handleContinueRemaining}
              >
                <span>{t('Continue remaining nodes')}</span>
              </Button>
            )}
          </>
        ) : activeCard.canConfirmInChat ? (
          <>
            <Button
              variant="plain"
              type="button"
              className="om-sa-approval-btn"
              data-quiet
              disabled={state === 'confirming' || refreshing}
              onClick={() => setState('dismissed')}
            >
              <RiCloseLine size={14} aria-hidden="true" />
              <span>{t('Cancel')}</span>
            </Button>
            {(activeCard.canvasArtifactId || (activeCard.projectId && onFocusTvCanvasNodes)) && (
              <Button
                variant="plain"
                type="button"
                className="om-sa-approval-btn"
                disabled={state === 'confirming' || refreshing}
                onClick={focusCanvas}
              >
                <span>{t('Open canvas')}</span>
              </Button>
            )}
            {errorInfo?.kind === 'expired_or_conflict' ? (
              <Button
                variant="plain"
                type="button"
                className="om-sa-approval-btn"
                data-primary
                disabled={!workspaceId || refreshing}
                onClick={() => { void handleRefreshQuote(); }}
              >
                <RiRefreshLine size={15} aria-hidden="true" />
                <span>{refreshing ? t('Refreshing quote…') : t('Refresh quote')}</span>
              </Button>
            ) : (
              <Button
                variant="plain"
                type="button"
                className="om-sa-approval-btn"
                data-primary
                disabled={!workspaceId || state === 'confirming' || refreshing}
                onClick={() => { void handleConfirm(); }}
              >
                <RiCheckLine size={15} aria-hidden="true" />
                <span>{state === 'confirming' ? t('Confirming…') : t('Confirm & run')}</span>
              </Button>
            )}
          </>
        ) : (
          <>
            <Button
              variant="plain"
              type="button"
              className="om-sa-approval-btn"
              data-quiet
              onClick={() => setState('dismissed')}
            >
              <RiCloseLine size={14} aria-hidden="true" />
              <span>{t('Cancel')}</span>
            </Button>
            {(activeCard.canvasArtifactId || (activeCard.projectId && onFocusTvCanvasNodes)) && (
              <Button
                variant="plain"
                type="button"
                className="om-sa-approval-btn"
                data-primary
                onClick={focusCanvas}
              >
                <span>{t('Open canvas to confirm')}</span>
              </Button>
            )}
          </>
        )}
      </div>
    </section>
  );
}
