/**
 * Event bus, session persistence, and 7-day cooldown storage for the E16
 * checkout-abandonment light recovery bar.
 *
 * Intentionally emits zero tracking events so shared modal/routing helpers can
 * notify it without violating Tracking v2 Section 7.1 Rule 1.
 */
import type { AccountSummary } from '../../../../shared/provider-directory';
import { normalizeStudio } from '../../../../tracking/v2/contract.ts';
import { safeLocalStorage, safeSessionStorage } from '../../utils/safeStorage';
import { isPaidSubscriberPlan } from '../../../../shared/plan-audience';

export const CHECKOUT_ABANDON_RECOVERY_HOOK_ID = 'checkout_abandon_recovery' as const;
export const CHECKOUT_ABANDON_COOLDOWN_MS = 7 * 24 * 60 * 60 * 1000;
export const CHECKOUT_ABANDON_DWELL_MS = 3_000;
const CHECKOUT_ABANDON_PENDING_TTL_MS = 30 * 60 * 1000;

const COOLDOWN_KEY_PREFIX = 'od.checkout-abandon-recovery.cooldown.v1:';
const DEVICE_COOLDOWN_KEY = `${COOLDOWN_KEY_PREFIX}device`;
const PENDING_SESSION_KEY = 'od.checkout-abandon-recovery.pending.v1';

export type RecoveryStudioId = 'super_agent' | 'game' | 'motion' | 'design';

export interface CheckoutAbandonContext {
  studioId?: string | null;
  baselinePlan?: string | null;
  baselineBalance?: number | null;
}

export interface PendingCheckoutAttempt {
  startedAt: number;
  studioId?: string;
  baselinePlan?: string;
  baselineBalance?: number | null;
}

export type CheckoutAbandonEvent =
  | { kind: 'modal_dismissed'; context: CheckoutAbandonContext }
  | { kind: 'external_checkout_started'; attempt: PendingCheckoutAttempt };

type AbandonListener = (event: CheckoutAbandonEvent) => void;

const listeners = new Set<AbandonListener>();
const cooldownMemory = new Map<string, number>();
let pendingAttemptMemory: PendingCheckoutAttempt | null = null;

export function normalizeRecoveryStudio(studioId?: string | null): RecoveryStudioId {
  const normalized = normalizeStudio(studioId);
  return normalized === 'none' ? 'super_agent' : normalized;
}

export function buildRecoveryPlacementId(studioId?: string | null): string {
  return `cloud_web__recovery__${normalizeRecoveryStudio(studioId)}__all__abandon_30s`;
}

export function parseAccountBalanceNumber(balance: string | null | undefined): number | null {
  if (typeof balance !== 'string' || balance.trim() === '') return null;
  const parsed = Number(balance);
  return Number.isFinite(parsed) ? parsed : null;
}

export function resolveRecoverySubjectKey(
  account: (AccountSummary & { appUserId?: string | null }) | null | undefined,
  deviceId?: string | null,
): string {
  if (account?.state === 'signed-in') {
    const appUserId = account.appUserId?.trim();
    const email = account.user?.email?.trim().toLowerCase();
    const name = account.user?.name?.trim().toLowerCase();
    const identity = appUserId || email || name;
    if (identity) return `acct:${identity}`;
  }
  const cleanDevice = deviceId?.trim();
  return cleanDevice ? `dev:${cleanDevice}` : 'device';
}

function readCooldownTimestamp(storageKey: string): number | null {
  const mem = cooldownMemory.get(storageKey);
  if (mem !== undefined) return mem;
  const storage = safeLocalStorage();
  if (!storage) return null;
  try {
    const raw = storage.getItem(storageKey);
    if (!raw) return null;
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  } catch {
    // fail-open: localStorage reads can fail in restricted contexts; fall back to in-memory cooldown.
    return null;
  }
}

function writeCooldownTimestamp(storageKey: string, timestamp: number): void {
  cooldownMemory.set(storageKey, timestamp);
  const storage = safeLocalStorage();
  if (!storage) return;
  try {
    storage.setItem(storageKey, String(timestamp));
  } catch {
    // fail-open: keep in-memory cooldown when storage quota or permissions reject writes.
  }
}

export function isRecoveryInCooldown(subjectKey: string, now = Date.now()): boolean {
  const keys = subjectKey === 'device'
    ? [DEVICE_COOLDOWN_KEY]
    : [`${COOLDOWN_KEY_PREFIX}${subjectKey}`, DEVICE_COOLDOWN_KEY];
  return keys.some(key => {
    const ts = readCooldownTimestamp(key);
    return ts !== null && now - ts < CHECKOUT_ABANDON_COOLDOWN_MS;
  });
}

export function recordRecoveryCooldown(subjectKey: string, now = Date.now()): void {
  writeCooldownTimestamp(DEVICE_COOLDOWN_KEY, now);
  if (subjectKey !== 'device') {
    writeCooldownTimestamp(`${COOLDOWN_KEY_PREFIX}${subjectKey}`, now);
  }
}

export function isAccountStillUnpaidAfterAttempt(
  baseline: Pick<CheckoutAbandonContext, 'baselinePlan' | 'baselineBalance'> | null | undefined,
  updated: AccountSummary | null | undefined,
): boolean {
  if (!updated || updated.state === 'signed-out') return true;
  if (updated.state !== 'signed-in' || updated.billingUnavailable) return false;
  if (isPaidSubscriberPlan(updated.plan)) return false;

  const prevPlan = baseline?.baselinePlan?.trim().toLowerCase();
  const nextPlan = updated.plan?.trim().toLowerCase();
  if (prevPlan && nextPlan && nextPlan !== prevPlan) return false;

  const prevBalance = baseline?.baselineBalance ?? null;
  const nextBalance = parseAccountBalanceNumber(updated.balance);
  if (prevBalance !== null && nextBalance !== null && nextBalance > prevBalance) return false;

  return true;
}

function writePendingAttempt(attempt: PendingCheckoutAttempt | null): void {
  pendingAttemptMemory = attempt;
  const storage = safeSessionStorage();
  if (!storage) return;
  try {
    if (attempt) storage.setItem(PENDING_SESSION_KEY, JSON.stringify(attempt));
    else storage.removeItem(PENDING_SESSION_KEY);
  } catch {
    // fail-open: sessionStorage writes can fail in restricted browsing contexts; memory state still applies.
  }
}

export function readPendingCheckoutAttempt(now = Date.now()): PendingCheckoutAttempt | null {
  let candidate = pendingAttemptMemory;
  if (!candidate) {
    const storage = safeSessionStorage();
    if (storage) {
      try {
        const raw = storage.getItem(PENDING_SESSION_KEY);
        if (raw) {
          const parsed = JSON.parse(raw) as Partial<PendingCheckoutAttempt>;
          if (typeof parsed.startedAt === 'number' && Number.isFinite(parsed.startedAt)) {
            candidate = {
              startedAt: parsed.startedAt,
              ...(typeof parsed.studioId === 'string' ? { studioId: parsed.studioId } : {}),
              ...(typeof parsed.baselinePlan === 'string' ? { baselinePlan: parsed.baselinePlan } : {}),
              ...(typeof parsed.baselineBalance === 'number' ? { baselineBalance: parsed.baselineBalance } : {}),
            };
          }
        }
      } catch {
        // fail-open: malformed sessionStorage JSON is ignored cleanly.
        candidate = null;
      }
    }
  }
  if (!candidate) return null;
  if (now - candidate.startedAt > CHECKOUT_ABANDON_PENDING_TTL_MS) {
    writePendingAttempt(null);
    return null;
  }
  return candidate;
}

export function consumePendingCheckoutAttempt(now = Date.now()): PendingCheckoutAttempt | null {
  const attempt = readPendingCheckoutAttempt(now);
  if (attempt) writePendingAttempt(null);
  return attempt;
}

export function notifyCheckoutAttemptStarted(context: CheckoutAbandonContext = {}): void {
  const attempt: PendingCheckoutAttempt = {
    startedAt: Date.now(),
    ...(context.studioId ? { studioId: context.studioId } : {}),
    ...(context.baselinePlan ? { baselinePlan: context.baselinePlan } : {}),
    ...(context.baselineBalance !== undefined ? { baselineBalance: context.baselineBalance } : {}),
  };
  writePendingAttempt(attempt);
  for (const listener of listeners) {
    listener({ kind: 'external_checkout_started', attempt });
  }
}

export function notifyUpgradeModalAbandoned(context: CheckoutAbandonContext = {}): void {
  for (const listener of listeners) {
    listener({ kind: 'modal_dismissed', context });
  }
}

export function subscribeCheckoutAbandon(listener: AbandonListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Test hook: reset in-memory and persisted cooldown & pending checkout state. */
export function resetCheckoutAbandonRecoveryState(): void {
  cooldownMemory.clear();
  pendingAttemptMemory = null;
  const local = safeLocalStorage();
  if (local) {
    try {
      const toRemove: string[] = [];
      for (let i = 0; i < local.length; i += 1) {
        const key = local.key(i);
        if (key && key.startsWith(COOLDOWN_KEY_PREFIX)) toRemove.push(key);
      }
      for (const key of toRemove) local.removeItem(key);
    } catch {
      // fail-open: ignore storage cleanup errors in test/restricted environments.
    }
  }
  const session = safeSessionStorage();
  if (session) {
    try {
      session.removeItem(PENDING_SESSION_KEY);
    } catch {
      // fail-open: ignore session storage cleanup errors in test/restricted environments.
    }
  }
}
