import { describe, expect, it } from 'vitest';
import type { AccountSummary } from '../../../shared/provider-directory';
import {
  NANO_BANANA_NEW_USER_CUTOFF_AT,
  NANO_BANANA_SIGNUP_PROMO_ENABLED,
  parseRegistrationTimestamp,
  resolveNanoBananaTicketAudience,
} from './nanoBananaPromoAudience';

const baseAccount = (overrides: Partial<AccountSummary>): AccountSummary => ({
  state: 'signed-out',
  consoleUrl: 'https://open-design.ai',
  ...overrides,
});

describe('nanoBananaPromoAudience', () => {
  it('keeps the 100-credit signup promo hidden while the master feature flag is off', () => {
    expect(NANO_BANANA_SIGNUP_PROMO_ENABLED).toBe(false);
    expect(resolveNanoBananaTicketAudience(baseAccount({ state: 'signed-out' }), '')).toBeNull();
    expect(resolveNanoBananaTicketAudience(baseAccount({
      state: 'signed-in',
      user: { name: 'New', createdAt: '2026-12-10T10:15:00+08:00' },
    }), '?preview-nb3-ticket=guest')).toBeNull();
  });

  it('parses ISO strings, epoch ms, and epoch seconds cleanly', () => {
    expect(parseRegistrationTimestamp('2026-12-10T00:00:00+08:00')).toBe(NANO_BANANA_NEW_USER_CUTOFF_AT);
    expect(parseRegistrationTimestamp(NANO_BANANA_NEW_USER_CUTOFF_AT)).toBe(NANO_BANANA_NEW_USER_CUTOFF_AT);
    expect(parseRegistrationTimestamp(Math.floor(NANO_BANANA_NEW_USER_CUTOFF_AT / 1000))).toBe(NANO_BANANA_NEW_USER_CUTOFF_AT);
    expect(parseRegistrationTimestamp('')).toBeNull();
    expect(parseRegistrationTimestamp(undefined)).toBeNull();
  });

  it('shows guest badge for signed-out visitors when enabled', () => {
    expect(resolveNanoBananaTicketAudience(baseAccount({ state: 'signed-out' }), '', true)).toBe('guest');
  });

  it('shows new-user badge only for signed-in accounts registered on or after 2026-12-10 00:00 +08:00 when enabled', () => {
    const oldUser = baseAccount({
      state: 'signed-in',
      user: { name: 'Old', createdAt: '2026-12-09T23:59:59+08:00' },
    });
    const cutoffUser = baseAccount({
      state: 'signed-in',
      user: { name: 'Cutoff', createdAt: '2026-12-10T00:00:00+08:00' },
    });
    const newUser = baseAccount({
      state: 'signed-in',
      user: { name: 'New', createdAt: '2026-12-10T10:15:00+08:00' },
    });
    const unknownUser = baseAccount({
      state: 'signed-in',
      user: { name: 'Unknown' },
    });

    expect(resolveNanoBananaTicketAudience(oldUser, '', true)).toBeNull();
    expect(resolveNanoBananaTicketAudience(cutoffUser, '', true)).toBe('new-user');
    expect(resolveNanoBananaTicketAudience(newUser, '', true)).toBe('new-user');
    expect(resolveNanoBananaTicketAudience(unknownUser, '', true)).toBeNull();
  });

  it('supports preview query overrides when enabled', () => {
    const oldUser = baseAccount({
      state: 'signed-in',
      user: { name: 'Old', createdAt: '2026-11-01T00:00:00+08:00' },
    });
    expect(resolveNanoBananaTicketAudience(oldUser, '?preview-nb3-ticket=guest', true)).toBe('guest');
    expect(resolveNanoBananaTicketAudience(oldUser, '?preview-nb3-ticket=new-user', true)).toBe('new-user');
    expect(resolveNanoBananaTicketAudience(baseAccount({ state: 'signed-out' }), '?preview-nb3-ticket=off', true)).toBeNull();
  });
});
