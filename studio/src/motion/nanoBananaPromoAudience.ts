import type { AccountSummary } from '../../../shared/provider-directory';

/**
 * Master switch for the Nano Banana 3 100-credit signup gift badge & hub promo bar.
 * Temporarily disabled until backend credit-granting is wired end-to-end.
 */
export const NANO_BANANA_SIGNUP_PROMO_ENABLED = false;

/**
 * New-user cutoff for the Nano Banana 3 100-credit ticket coupon:
 * users who registered on or after 2026-12-10 00:00:00 +08:00 qualify as new users.
 */
export const NANO_BANANA_NEW_USER_CUTOFF_AT = Date.parse('2026-12-10T00:00:00+08:00');
export const NANO_BANANA_TICKET_PREVIEW_PARAM = 'preview-nb3-ticket';

export type NanoBananaTicketAudience = 'guest' | 'new-user';

/** Parses ISO-8601 strings, epoch milliseconds, or epoch seconds into a UTC epoch ms timestamp. */
export function parseRegistrationTimestamp(value: string | number | null | undefined): number | null {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value <= 0) return null;
    // Treat 10-digit Unix timestamps (< 1e11) as seconds; 13-digit values as milliseconds.
    return value < 1e11 ? Math.round(value * 1000) : Math.round(value);
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (/^\d+$/.test(trimmed)) {
      return parseRegistrationTimestamp(Number(trimmed));
    }
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function readPreviewOverride(search?: string): NanoBananaTicketAudience | 'off' | null {
  const query = search ?? (typeof window !== 'undefined' ? window.location.search : '');
  if (!query) return null;
  try {
    const raw = new URLSearchParams(query).get(NANO_BANANA_TICKET_PREVIEW_PARAM)?.trim().toLowerCase();
    if (raw === 'guest') return 'guest';
    if (raw === 'new-user' || raw === 'new') return 'new-user';
    if (raw === 'off' || raw === '0' || raw === 'false' || raw === 'old') return 'off';
  } catch {
    // Ignore malformed search query strings.
  }
  return null;
}

/**
 * Resolves which Nano Banana 3 promotional ticket (if any) to display:
 * - Signed-out visitors → `'guest'` ("注册即送 100 张额度! · 立即注册 →")
 * - Signed-in users registered on/after 2026-12-10 00:00 +08:00 → `'new-user'` ("新客已赠 100 张额度! · 立即体验 →")
 * - Existing signed-in users registered before the cutoff → `null` (hidden)
 */
export function resolveNanoBananaTicketAudience(
  account: AccountSummary | null | undefined,
  search?: string,
  enabled = NANO_BANANA_SIGNUP_PROMO_ENABLED,
): NanoBananaTicketAudience | null {
  if (!enabled) return null;
  const preview = readPreviewOverride(search);
  if (preview === 'off') return null;
  if (preview) return preview;
  if (!account) return null;
  if (account.state === 'signed-out') return 'guest';
  if (account.state === 'signed-in') {
    const registeredAt = parseRegistrationTimestamp(account.user?.createdAt);
    if (registeredAt !== null && registeredAt >= NANO_BANANA_NEW_USER_CUTOFF_AT) {
      return 'new-user';
    }
  }
  return null;
}
