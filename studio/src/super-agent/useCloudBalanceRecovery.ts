import { useCallback, useEffect, useRef, useState } from 'react';
import { classifyBalanceGateAudience } from '../../../shared/plan-audience';
import type { AccountSummary } from '../../../shared/provider-directory';
import { useAccountSummary } from '../motion/AccountSettings';
import { quotaShare } from '../motion/BalanceEntry';
import { readAccountPlan } from '../motion/entitlementAttribution';
import { notifyProvidersChanged } from '../motion/useProviderDirectory';

const POLL_INTERVAL_MS = 5000;
const MAX_POLL_ATTEMPTS = 36; // 3 minutes
const RETURN_CHECK_THROTTLE_MS = 1500;

type BalanceRecoveryBaseline =
  | { state: 'signed-in'; plan: string | undefined; balance: number | null; quota: number | null }
  | { state: 'signed-out' };

function parseBalanceNumber(balance: string | null | undefined): number | null {
  if (typeof balance !== 'string' || balance.trim() === '') return null;
  const num = Number(balance);
  return Number.isFinite(num) ? num : null;
}

function captureBalanceBaseline(account: AccountSummary | null | undefined): BalanceRecoveryBaseline | null {
  if (!account) return null;
  if (account.state === 'signed-in' && !account.billingUnavailable) {
    return {
      state: 'signed-in',
      plan: readAccountPlan(account),
      balance: parseBalanceNumber(account.balance),
      quota: quotaShare(account.quota),
    };
  }
  if (account.state === 'signed-out') {
    return { state: 'signed-out' };
  }
  return null;
}

function hasBalanceRecoveryImproved(
  baseline: BalanceRecoveryBaseline | null,
  updated: AccountSummary | null | undefined,
): boolean {
  if (!updated || updated.state !== 'signed-in' || updated.billingUnavailable) return false;
  const nextPlan = readAccountPlan(updated);
  const nextBalance = parseBalanceNumber(updated.balance);
  const nextQuota = quotaShare(updated.quota);
  if (!baseline) {
    return nextBalance !== null && nextBalance > 0;
  }
  if (baseline.state === 'signed-out') {
    return (nextBalance !== null && nextBalance > 0) || classifyBalanceGateAudience(nextPlan) === 'paid';
  }
  if (baseline.plan && nextPlan && nextPlan !== baseline.plan) return true;
  if (baseline.balance !== null && nextBalance !== null && nextBalance > baseline.balance) return true;
  return baseline.quota !== null && nextQuota !== null && nextQuota > baseline.quota;
}

/**
 * Preserves automatic chat recovery when Cloud Web balance-gate anchors open
 * hosted Pricing / Recharge in another tab without opening MonetizationGateModal.
 */
export function useCloudBalanceRecovery({
  enabled,
  account,
  onRecovered,
}: {
  enabled: boolean;
  account: AccountSummary | null | undefined;
  onRecovered?: () => void | Promise<unknown>;
}) {
  // Keep enabled=false so external motion:account-changed broadcasts never supersede our billing refresh.
  const { refresh } = useAccountSummary({ eager: false, enabled: false });
  const [armed, setArmed] = useState(false);

  const accountRef = useRef(account);
  accountRef.current = account;
  const onRecoveredRef = useRef(onRecovered);
  onRecoveredRef.current = onRecovered;

  const baselineRef = useRef<BalanceRecoveryBaseline | null>(null);
  const checkInFlightRef = useRef(false);
  const recoveredRef = useRef(false);
  const pollAttemptsRef = useRef(0);
  const lastReturnCheckAtRef = useRef(0);

  const triggerRecovered = useCallback(() => {
    if (recoveredRef.current) return;
    const callback = onRecoveredRef.current;
    if (!callback) return;
    recoveredRef.current = true;
    setArmed(false);
    notifyProvidersChanged();
    void Promise.resolve()
      .then(() => callback())
      .catch(() => {
        recoveredRef.current = false;
      });
  }, []);

  const checkNow = useCallback(async () => {
    if (checkInFlightRef.current || recoveredRef.current) return;
    checkInFlightRef.current = true;
    try {
      const updated = await refresh(true);
      if (hasBalanceRecoveryImproved(baselineRef.current, updated)) {
        triggerRecovered();
      }
    } catch {
      // fail-open: transient billing refresh failures leave recovery armed for the next return or poll.
    } finally {
      checkInFlightRef.current = false;
    }
  }, [refresh, triggerRecovered]);

  // Also react if another host (e.g. EntitlementModalHost) already refreshed the shared account store.
  useEffect(() => {
    if (!armed || !enabled || recoveredRef.current) return;
    if (hasBalanceRecoveryImproved(baselineRef.current, account)) {
      triggerRecovered();
    }
  }, [armed, enabled, account, triggerRecovered]);

  useEffect(() => {
    if (!armed || !enabled) return;
    const timer = window.setInterval(() => {
      pollAttemptsRef.current += 1;
      if (pollAttemptsRef.current > MAX_POLL_ATTEMPTS) {
        setArmed(false);
        return;
      }
      void checkNow();
    }, POLL_INTERVAL_MS);

    const onReturn = () => {
      if (document.visibilityState !== 'visible') return;
      const now = Date.now();
      if (now - lastReturnCheckAtRef.current < RETURN_CHECK_THROTTLE_MS) return;
      lastReturnCheckAtRef.current = now;
      void checkNow();
    };

    window.addEventListener('focus', onReturn);
    window.addEventListener('pageshow', onReturn);
    document.addEventListener('visibilitychange', onReturn);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('focus', onReturn);
      window.removeEventListener('pageshow', onReturn);
      document.removeEventListener('visibilitychange', onReturn);
    };
  }, [armed, enabled, checkNow]);

  const armRecovery = useCallback(() => {
    if (!enabled || !onRecoveredRef.current || recoveredRef.current) return;
    baselineRef.current = captureBalanceBaseline(accountRef.current);
    pollAttemptsRef.current = 0;
    lastReturnCheckAtRef.current = 0;
    setArmed(true);
  }, [enabled]);

  return { armRecovery };
}
