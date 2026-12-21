import type { CloudAccountSummary } from './cloudAccountTypes';
import { trackV2ElementClicked, type V2ClientEventContext } from './trackingV2';

type V2ClickProps = Parameters<typeof trackV2ElementClicked>[0];

const DAY_MS = 24 * 60 * 60 * 1000;

export const TEAM_INVITE_COOLDOWN_KEYS = {
  exportBanner: 'od:team-invite-export-dismissed-until',
} as const;

export function canInviteToWorkspace(account: CloudAccountSummary | null | undefined): boolean {
  if (!account || account.state !== 'signed-in') return false;
  if (!account.consoleUrl?.trim()) return false;
  const role = account.activeWorkspace?.role;
  return !role || role === 'owner' || role === 'admin';
}

/**
 * Shows solo-workspace collaboration prompts until backend reports >= 2 members
 * (OPEND-8266 adds `memberCount` to workspace summaries; undefined falls back to eligible).
 */
export function shouldShowSoloTeamInvitePrompt(account: CloudAccountSummary | null | undefined): boolean {
  if (!canInviteToWorkspace(account)) return false;
  const count = account?.activeWorkspace?.memberCount;
  if (typeof count === 'number' && Number.isFinite(count) && count >= 2) return false;
  return true;
}

export type TeamConsoleIntent = 'members' | 'invite' | 'create';

export function buildTeamConsoleUrl(
  account: CloudAccountSummary | null | undefined,
  intent: TeamConsoleIntent = 'invite',
): string | null {
  const rawBase = account?.consoleUrl?.trim();
  if (!rawBase) return null;
  const externalWsId = account?.activeWorkspace?.externalWorkspaceId?.trim();
  try {
    const url = new URL(rawBase);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    url.pathname = url.pathname.replace(/\/(?:settings|team)\/?$/, '').replace(/\/?$/, '/team');
    if (intent !== 'create' && externalWsId) {
      const params = new URLSearchParams({ workspaceId: externalWsId });
      if (intent === 'invite') {
        params.set('invite', 'auto');
        params.set('workspaceScope', 'invite');
      }
      url.search = params.toString();
    } else {
      url.search = '';
    }
    url.hash = '';
    return url.href;
  } catch {
    return null;
  }
}

export function buildTeamInviteUrl(account: CloudAccountSummary | null | undefined): string | null {
  return buildTeamConsoleUrl(account, 'invite');
}

export function isInvitePromptDismissed(storageKey: string): boolean {
  if (typeof window === 'undefined') return false;
  try {
    const raw = window.localStorage.getItem(storageKey);
    if (!raw) return false;
    const until = Number(raw);
    if (!Number.isFinite(until)) return false;
    return Date.now() < until;
  } catch {
    return false;
  }
}

export function dismissInvitePrompt(storageKey: string, cooldownDays = 14): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(storageKey, String(Date.now() + cooldownDays * DAY_MS));
  } catch {
    // Ignore storage restrictions.
  }
}

export interface OpenTeamInviteTracking {
  page: V2ClickProps['page'];
  area: V2ClickProps['area'];
  optionValue?: string;
  workId?: string;
  ctx?: V2ClientEventContext;
}

export function openTeamInvitePage(
  account: CloudAccountSummary | null | undefined,
  tracking: OpenTeamInviteTracking,
): boolean {
  const href = buildTeamInviteUrl(account);
  if (!href) return false;
  trackV2ElementClicked(
    {
      page: tracking.page,
      area: tracking.area,
      element: 'share',
      nav_target: 'external',
      option_value: tracking.optionValue ?? 'invite_teammates',
      ...(tracking.workId ? { work_id: tracking.workId } : {}),
    },
    tracking.ctx,
  );
  window.open(href, '_blank', 'noopener,noreferrer');
  return true;
}
