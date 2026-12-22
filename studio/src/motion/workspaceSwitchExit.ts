import { navigateWorkspaceHistory } from '../utils/workspaceHistory';
import { cancelAuthPendingIntent } from './authRecoveryStore';
import type { CloudAccountSummary } from './cloudAccountTypes';

export function recoveredFromRemovedTeam(previous: CloudAccountSummary | null, current: CloudAccountSummary | null) {
  const team = previous?.activeWorkspace;
  return team?.workspaceType === 'team' && previous?.userId && previous.userId === current?.userId &&
    current.state === 'signed-in' && current.activeWorkspace?.workspaceType === 'personal' &&
    current.workspaces && !current.workspaces.some(ws => ws.id === team.id);
}

/**
 * Resolve a safe workspace-level destination when switching workspaces from a
 * workspace-scoped entity route (e.g. `/agent/<chatId>`, `/design/projects/<id>`,
 * `/editor/<id>`) so the app exits the previous workspace's entity cleanly instead
 * of refetching it under the new workspace and showing a load failure (OPEND-8451).
 */
export function workspaceSwitchExitHref(href: string): string | null {
  try {
    const url = new URL(href, 'http://localhost');
    const path = url.pathname.replace(/\/+$/, '') || '/';
    if (/^\/agent\/.+/.test(path)) return '/agent';
    if (/^\/design\/projects\/.+/.test(path)) return '/design';
    if (/^\/editor\/.+/.test(path)) return '/motion';
    if (/^\/assets\/.+/.test(path)) return '/assets';
    if (/^\/scenarios\/[^/]+\/.+/.test(path)) return '/scenarios';
    if (/^\/studios\/tv\/.+/.test(path)) return '/studios/tv';
    if (path === '/studios/game' && (url.searchParams.has('game') || url.searchParams.has('project'))) {
      return '/studios/game';
    }
    if (url.searchParams.has('chat')) return '/agent';
    if (url.searchParams.has('designProject')) return '/design';
    if (url.searchParams.has('project') || /^#project\/.+/.test(url.hash)) return '/explore';
    return null;
  } catch {
    // fail-open: malformed locations have no safe exit target.
    return null;
  }
}

export async function exitRemovedTeam() {
  // Keep pending input without automatically submitting it to another workspace.
  cancelAuthPendingIntent();
  const exit = workspaceSwitchExitHref(window.location.href);
  if (exit) await navigateWorkspaceHistory(exit, true).catch(() => {
    // fail-open: a navigation failure must not prevent clearing the previous team's account state.
  });
}
