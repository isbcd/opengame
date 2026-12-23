import { blockWorkspaceWrites, workspaceBlocked, WORKSPACE_TRANSITION } from './workspaceTransition';
import { guardStoredDrafts, canChangeWorkspace, subscribeWorkspaceIdle, WORKSPACE_LOCK } from './workspaceEditGuard';
import { safeLocalStorage } from '../utils/safeStorage';
import { browserRequest } from './diagnosticRequests';
import { subscribePrivateAccountChanged } from './swrCache';
import { apiUrl } from '../../../shared/api-paths';
import { HOST_WORKSPACE_PATH } from '../../../gateway/account-paths';
import type { CloudAccountSummary, CloudWorkspaceSummary } from './cloudAccountTypes';

type StudioSession = {
  authenticated: boolean;
  authMode: string;
  authMethod: string;
  user: { id: string; appUserId: string };
  authUserId: string;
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
  const response = await browserRequest(url, {
    ...(body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
      : { method: 'GET' }),
    credentials: 'same-origin', mode: 'same-origin', redirect: 'error', cache: 'no-store', signal,
  });
  if (response.status !== 200 || !response.headers.get('content-type')?.startsWith('application/json')) {
    throw new Error('Workspace refresh unavailable');
  }
  return response.json();
}

// A notice invalidates the selection. Only a new document publishes the account.
export function watchCloudWorkspace(account: () => CloudAccountSummary | null) {
  const local = safeLocalStorage();
  if (location.protocol !== 'https:' || !navigator.locks || !local) return () => {};
  const storage = local;
  let channel: BroadcastChannel;
  try { channel = new window.BroadcastChannel('od-auth-session'); } catch { return () => {}; }
  const stopDraftGuard = guardStoredDrafts();
  const lifetime = new AbortController();
  const { signal } = lifetime;
  let pending = false;
  let running = false;
  let signingOut = false;
  let rerun = false;
  let reloading = false;

  function reload() {
    blockWorkspaceWrites();
    if (!canChangeWorkspace()) return;
    reloading = true;
    document.body.inert = true;
    location.reload();
  }

  async function reconcile(exclusive: boolean) {
    // A peer may have completed the POST, failed or closed while holding the lock.
    if (workspaceBlocked()) {
      if (!exclusive) return;
      if (storage.getItem(WORKSPACE_TRANSITION)?.startsWith('pending:')) {
        storage.setItem(WORKSPACE_TRANSITION, crypto.randomUUID());
      }
      return reload();
    }
    const owner = account();
    if (!owner || signingOut || !pending) return;
    const read = AbortSignal.any([signal, AbortSignal.timeout(12_000)]);
    const current = () => {
      const active = account();
      return !read.aborted && pending && !signingOut && active?.userId === owner.userId &&
        active?.appUserId === owner.appUserId && active?.activeWorkspace?.id === owner.activeWorkspace?.id;
    };
    const session = await request<StudioSession>('/auth/me', read);
    if (!current() || !session.authenticated || session.authMethod !== 'session_cookie' ||
        session.authMode !== 'oidc' || session.user?.id !== owner.userId ||
        session.user.appUserId !== owner.appUserId || !identifier(session.authUserId)) return;
    if (session.activeWorkspaceId !== owner.activeWorkspace?.id) return reload();
    if (!exclusive) return;
    const candidate = async () => {
      const selection = await request<CloudSelection>(HOST_WORKSPACE_PATH, read);
      if (!current() || selection.userId !== session.authUserId || selection.appUserId !== session.user.appUserId ||
          !identifier(selection.workspaceId) || selection.workspaceId !== selection.activeWorkspaceId ||
          !Number.isSafeInteger(selection.activeWorkspaceVersion) || selection.activeWorkspaceVersion < 0 ||
          !['personal', 'team'].includes(selection.workspaceType) || selection.memberStatus !== 'active' ||
          !identifier(selection.workspaceMemberId) || selection.lifecycleState !== 'active' ||
          !['owner', 'admin', 'member'].includes(selection.role)) return;
      const target = uniqueWorkspace(session.workspaces, selection);
      if (target) return { target, selection };
    };
    let next = await candidate();
    if (!next || !canChangeWorkspace()) return;
    let previousWorkspaceId = session.activeWorkspaceId;
    if (next.target.id === previousWorkspaceId) {
      pending = false;
      return;
    }
    storage.setItem(WORKSPACE_TRANSITION, 'pending:' + crypto.randomUUID());
    blockWorkspaceWrites();
    document.body.inert = true;
    try {
      // The identity service has no version. A reversal may have happened while
      // its last reply was in flight. Only follow a strictly newer selection.
      while (next && next.target.id !== previousWorkspaceId && current()) {
        const { userId, appUserId, workspaceId, activeWorkspaceId, workspaceMemberId, workspaceType,
          memberStatus, role, lifecycleState, activeWorkspaceVersion } = next.selection;
        const result = await request<{ ok: boolean; activeWorkspaceId: string }>(
          apiUrl('account/workspaces/sync'), read, { userId, appUserId, workspaceId, activeWorkspaceId,
            workspaceMemberId, workspaceType, memberStatus, role, lifecycleState, previousWorkspaceId });
        if (!current() || !result.ok || result.activeWorkspaceId !== next.target.id) break;
        previousWorkspaceId = next.target.id;
        next = await candidate();
        if (!next || next.selection.activeWorkspaceVersion <= activeWorkspaceVersion) break;
      }
    } finally {
      pending = false;
      // Even a lost response can mean the cookie was updated. Never unlock this document.
      try { storage.setItem(WORKSPACE_TRANSITION, crypto.randomUUID()); }
      finally { reload(); }
    }
  }

  function run() {
    if (reloading || signal.aborted || (!pending && !workspaceBlocked())) return;
    const idle = canChangeWorkspace();
    if (workspaceBlocked()) {
      blockWorkspaceWrites();
      if (idle) document.body.inert = true;
    }
    if (running) {
      rerun = true;
      return;
    }
    running = true;
    void (idle ? navigator.locks.request(WORKSPACE_LOCK, { signal }, () => reconcile(true)) : reconcile(false))
      .catch(() => {
        if (!signal.aborted && !reloading) console.warn('Workspace refresh unavailable');
      })
      .finally(() => {
        running = false;
        if (rerun && !reloading) {
          rerun = false;
          run();
        }
      });
  }
  channel.onmessage = ({ data }) => {
    if (data?.type === 'workspace_changed' && Object.keys(data).length === 1 && !signingOut) {
      pending = true;
      run();
    } else if (data === 'changed' || data?.type === 'signing_out' || data?.type === 'signed_out') {
      pending = false;
      signingOut = data?.type === 'signing_out';
    }
  };
  window.addEventListener('storage', event => {
    if (event.key === WORKSPACE_TRANSITION) run();
  }, { signal });
  const stopAccount = subscribePrivateAccountChanged(run);
  const stopIdle = subscribeWorkspaceIdle(run);
  window.addEventListener('focus', run, { signal });
  document.addEventListener('visibilitychange', run, { signal });
  for (const event of ['scrollend', 'pause', 'ended', 'close', 'focusout']) {
    document.addEventListener(event, run, { signal, capture: true });
  }
  run();
  return () => {
    lifetime.abort();
    channel.close();
    stopAccount();
    stopIdle();
    stopDraftGuard();
  };
}
