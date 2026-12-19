import { planMediaEntitlement } from '../../../../shared/account-plan';
import type { AccountSummary } from '../../../../shared/provider-directory';
import { quotaShare } from '../BalanceEntry';
import { evaluateEntitlementRefresh, readAccountPlan } from '../entitlementAttribution';
import type { MonetizationGateKind, MonetizationGateRequest } from './monetizationGateBus';

export function parseBalanceNumber(balance: string | null | undefined): number | null {
  if (typeof balance !== 'string' || balance.trim() === '') return null;
  const num = Number(balance);
  return Number.isFinite(num) ? num : null;
}

export function hasEntitlementImproved(
  gateKind: MonetizationGateKind,
  prevPlan: string | undefined,
  prevBalance: number | null,
  prevQuota: number | null,
  updated: AccountSummary | null | undefined,
  options?: { reason?: MonetizationGateRequest['reason']; requiredPlan?: MonetizationGateRequest['requiredPlan'] },
): boolean {
  if (!updated || updated.state !== 'signed-in' || updated.billingUnavailable) return false;
  const { planChanged } = evaluateEntitlementRefresh(prevPlan, updated);
  const nextPlan = readAccountPlan(updated);
  const effectiveKind: MonetizationGateKind =
    gateKind === 'balance' && options?.reason === 'plan_not_included' ? 'plan' : gateKind;
  switch (effectiveKind) {
    case 'plan':
      if (options?.requiredPlan === 'pro') {
        return planChanged && !['free', 'go', 'plus'].includes(nextPlan ?? '');
      }
      return planChanged && planMediaEntitlement(nextPlan) !== 'not-included';
    case 'resolution':
      return planChanged && !['free', 'go', 'plus'].includes(nextPlan ?? '');
    case 'concurrency':
      return planChanged;
    case 'balance': {
      if (planChanged) return true;
      const nextBalance = parseBalanceNumber(updated.balance);
      if (prevBalance !== null && nextBalance !== null && nextBalance > prevBalance) return true;
      const nextQuota = quotaShare(updated.quota);
      return prevQuota !== null && nextQuota !== null && nextQuota > prevQuota;
    }
  }
}
