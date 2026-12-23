import { currentWorkspaceTransition, markWorkspaceUncertain, workspaceUncertain, WORKSPACE_TRANSITION } from './workspaceTransition';
import { guardStoredDrafts, canChangeWorkspace, WORKSPACE_LOCK } from './workspaceEditGuard';
import { apiUrl } from '../../../shared/api-paths';
import type { CloudAccountSummary, CloudSummaryApiResponse, CloudWorkspaceSummary } from './cloudAccountTypes';

type StudioSession = {
  authenticated: boolean;
  authMode: string;
  authMethod: string;
  user: { id: string; appUserId: string };
  authUserId: string;
  workspaceMemberId: string;
  activeWorkspaceId: string;
  workspaces: CloudWorkspaceSummary[];
};

type CloudSelection = {
  userId: string;
  appUserId: string;
  workspaceId: string;
  activeWorkspaceId: string;
  activeWorkspaceVersion: number;
  workspaceType: 'personal' | 'team';
  workspaceMemberId: string;
  memberStatus: string;
  lifecycleState: string;
  role: string;
};

function identifier(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.trim() === value;
}

function uniqueWorkspace(directory: CloudWorkspaceSummary[], selection: CloudSelection) {
  if (!Array.isArray(directory)) return;
  const matches = directory.filter(item => item?.externalWorkspaceId === selection.workspaceId);
  if (matches.length === 1 && matches[0].workspaceType === selection.workspaceType && identifier(matches[0].id)) {
    return matches[0];
  }
}

async function request<T>(url: string, signal: AbortSignal, body?: object): Promise<T> {
  const response = await fetch(url, {
    ...(body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
      : { method: 'GET' }),
    credentials: 'same-origin', mode: 'same-origin', redirect: 'error', cache: 'no-store', signal,
  });
  if (response.status !== 200 || !response.headers.get('content-type')?.startsWith('application/json')) {
    throw new Error('Workspace refresh unavailable');
  }
  return response.json();
}

type Refresh = {
  account: CloudAccountSummary;
  generation: number;
  current: () => boolean;
  commit: (summary: CloudSummaryApiResponse) => void;
};

/** A notification invalidates a read. It never chooses a workspace or starts an auth flow. */
export function watchCloudWorkspace(begin: () => Refresh | null) {
  if (location.protocol !== 'https:') return () => {};
  let channel: BroadcastChannel;
  try {
    channel = new window.BroadcastChannel('od-auth-session');
  } catch {
    return () => {};
  }
  const stopDraftGuard = guardStoredDrafts();
  let failures = 0;
  let marker: string | null = null;
  function finishTransition() {
    if (marker && currentWorkspaceTransition() === marker) localStorage.removeItem(WORKSPACE_TRANSITION);
    marker = null;
    failures = 0;
    markWorkspaceUncertain(false);
  }
  let controller: AbortController | undefined;
  let timer: number | undefined;
  let pending: number | undefined;
  let latest: { generation: number; selection: CloudSelection; complete: boolean } | undefined;

  async function reconcile(refresh: Refresh, lifetime: AbortSignal, exclusive: boolean) {
    const signal = AbortSignal.any([lifetime, AbortSignal.timeout(15_000)]);
    const { account, generation } = refresh;
    const current = () => !signal.aborted && refresh.current();
    if (!current()) return;
    const session = await request<StudioSession>('/auth/me', signal);
    if (!current() || session.authenticated !== true || session.authMethod !== 'session_cookie' ||
        session.authMode !== 'oidc' || session.user?.id !== account.userId ||
        session.user.appUserId !== account.appUserId || !identifier(session.authUserId)) return;

    // Use the browser's own AMR session. No project or workspace selector may be added here.
    const readSelection = () => request<CloudSelection>('/api/v1/workspaces/current', signal);
    const selection = await readSelection();
    if (!current() || selection.userId !== session.authUserId || selection.appUserId !== session.user.appUserId ||
        !identifier(selection.workspaceId) || selection.workspaceId !== selection.activeWorkspaceId ||
        !Number.isSafeInteger(selection.activeWorkspaceVersion) || selection.activeWorkspaceVersion < 0 ||
        !['personal', 'team'].includes(selection.workspaceType) || selection.memberStatus !== 'active' ||
        !identifier(selection.workspaceMemberId) || selection.lifecycleState !== 'active' ||
        !['owner', 'admin', 'member'].includes(selection.role)) return;

    if (latest?.generation === generation) {
      const previous = latest.selection;
      if (selection.activeWorkspaceVersion < previous.activeWorkspaceVersion) return;
      if (selection.activeWorkspaceVersion === previous.activeWorkspaceVersion) {
        if (selection.workspaceId !== previous.workspaceId) return;
        if (!workspaceUncertain() && latest.complete && session.activeWorkspaceId === account.activeWorkspace?.id &&
            selection.workspaceId === account.activeWorkspace?.externalWorkspaceId) {
          pending = undefined;
          return;
        }
      }
    }
    latest = { generation, selection, complete: false };
    const target = uniqueWorkspace(session.workspaces, selection);
    if (!target) return;
    const switching = target.id !== session.activeWorkspaceId || target.id !== account.activeWorkspace?.id;
    if (!switching && (selection.workspaceId !== account.activeWorkspace?.externalWorkspaceId ||
        selection.workspaceMemberId !== session.workspaceMemberId)) return;

    // A preceding tab may have completed the shared session update already.
    // Only the first tab writes. Once the session moves, finish publishing the
    // verified summary even if input arrives while the response is in flight.
    if (target.id === session.activeWorkspaceId && selection.workspaceMemberId !== session.workspaceMemberId) return;
    if (target.id !== session.activeWorkspaceId) {
      if (!exclusive || !canChangeWorkspace()) return;
      const { userId, appUserId, workspaceId, activeWorkspaceId, workspaceMemberId, workspaceType,
        memberStatus, role, lifecycleState } = selection;
      // Keep the lock until the server settles, even if a newer notification
      // supersedes this result. Never forward cookies or authorization headers.
      marker = crypto.randomUUID();
      localStorage.setItem(WORKSPACE_TRANSITION, marker);
      markWorkspaceUncertain(true);
      const result = await request<{ ok: boolean; activeWorkspaceId: string }>(
        apiUrl('account/workspaces/sync'), AbortSignal.timeout(12_000),
        { userId, appUserId, workspaceId, activeWorkspaceId, workspaceMemberId, workspaceType,
          memberStatus, role, lifecycleState, previousWorkspaceId: session.activeWorkspaceId },
      );
      if (!current() || result.ok !== true || result.activeWorkspaceId !== target.id) return;
      // Internal identity has no version. Re-read the browser selection after
      // the conditional session update before committing any account state.
      const confirmed = await readSelection();
      if (!current()) return;
      if (confirmed.activeWorkspaceVersion !== selection.activeWorkspaceVersion ||
          confirmed.userId !== userId || confirmed.appUserId !== appUserId ||
          confirmed.workspaceId !== workspaceId || confirmed.activeWorkspaceId !== workspaceId ||
          confirmed.workspaceMemberId !== workspaceMemberId || confirmed.workspaceType !== workspaceType ||
          confirmed.memberStatus !== memberStatus || confirmed.lifecycleState !== lifecycleState ||
          confirmed.role !== role) {
        if (confirmed.appUserId === appUserId && confirmed.userId === userId &&
            confirmed.activeWorkspaceVersion > selection.activeWorkspaceVersion) invalidate();
        return;
      }
    }
    const raw = await request<CloudSummaryApiResponse>(apiUrl('account/summary?refresh=true'), signal);
    if (!current() || raw.authenticated !== true || raw.authMethod !== 'session_cookie' ||
        raw.authMode !== 'oidc' || raw.user?.id !== account.userId || raw.user?.appUserId !== account.appUserId ||
        raw.activeWorkspace?.id !== target.id || raw.activeWorkspace.externalWorkspaceId !== selection.workspaceId ||
        uniqueWorkspace(raw.workspaces ?? [], selection)?.id !== target.id || !raw.billing || raw.billing.unavailable) return;
    refresh.commit(raw);
    finishTransition();
    if (latest?.selection === selection) latest.complete = true;
    pending = undefined;
  }

  function invalidate(retryGeneration?: number, delay = 50) {
    controller?.abort();
    window.clearTimeout(timer);
    const refresh = begin();
    pending = undefined;
    if (!refresh) return;
    if (!workspaceUncertain() && retryGeneration !== undefined && refresh.generation !== retryGeneration) return;
    pending = refresh.generation;
    controller = new AbortController();
    const signal = controller.signal;
    timer = window.setTimeout(() => {
      if (signal.aborted) return;
      // Serialize the entire read/write/read sequence across idle Studio tabs.
      // Even a return to the original space must wait for an older POST to settle.
      const run = async () => {
        if (navigator.locks && canChangeWorkspace()) {
          await navigator.locks.request(WORKSPACE_LOCK, { signal }, () => {
            // If the writer closed, only the next exclusive holder may retire
            // its marker, and only after reconciling the shared cookie.
            marker = currentWorkspaceTransition();
            return reconcile(refresh, signal, true);
          });
        } else {
          await reconcile(refresh, signal, false);
        }
      };
      void run().catch(() => {
        // A failed response does not tell us whether the session was written.
      }).finally(() => {
        if (!signal.aborted && workspaceUncertain() && pending !== undefined) {
          invalidate(undefined, Math.min(5000, 100 * 2 ** Math.min(failures++, 6)));
        }
      });
    }, delay);
  }
  channel.onmessage = ({ data }) => {
    if (data?.type === 'workspace_changed' && Object.keys(data).length === 1) invalidate();
    if (data === 'changed' || data?.type === 'signing_out' || data?.type === 'signed_out') {
      controller?.abort();
      window.clearTimeout(timer);
      pending = undefined;
      latest = undefined;
      finishTransition();
    }
  };
  const retry = () => {
    if (pending !== undefined && document.visibilityState === 'visible') invalidate(pending);
  };
  const storage = (event: StorageEvent) => {
    if (event.key !== WORKSPACE_TRANSITION) return;
    if (event.newValue) markWorkspaceUncertain(true);
    if (workspaceUncertain()) invalidate();
  };
  window.addEventListener('storage', storage);
  const hydrated = () => {
    if (workspaceUncertain() && pending === undefined) invalidate();
  };
  window.addEventListener('motion:account-changed', hydrated);
  if (currentWorkspaceTransition()) {
    markWorkspaceUncertain(true);
    invalidate();
  }
  window.addEventListener('motion:workspace-idle', retry);
  window.addEventListener('focus', retry);
  document.addEventListener('visibilitychange', retry);
  return () => {
    window.clearTimeout(timer);
    controller?.abort();
    channel.onmessage = null;
    channel.close();
    window.removeEventListener('storage', storage);
    window.removeEventListener('motion:account-changed', hydrated);
    window.removeEventListener('motion:workspace-idle', retry);
    window.removeEventListener('focus', retry);
    document.removeEventListener('visibilitychange', retry);
    stopDraftGuard();
    markWorkspaceUncertain(false);
  };
}
