import { DraftRecoveryContext } from './draftRecovery';
import { useCallback, useContext, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { workbenchHost } from '../../platform/hosted-runtime';
import {
  DesignCloudApiError,
  logoutDesignSession,
  type DesignAuthSession as Session,
} from '../../providers/design-cloud-client';
import type { WorkspaceCollabContext, WorkspaceDirectoryItem } from '../../shims/contracts';

interface DesignSessionPayload {
  authenticated: boolean;
  user?: {
    authUserId: string;
    appUserId: string;
    displayName: string;
    email: string | null;
    avatarUrl: string | null;
  };
  activeWorkspaceId?: string | null;
  canSwitchWorkspace?: boolean;
  amrConsoleUrl?: string | null;
  workspaces?: Array<{
    workspaceId: string;
    workspaceName: string;
    workspaceType: 'personal' | 'team';
    workspaceMemberId: string;
    role: 'owner' | 'admin' | 'member';
    lifecycleState: 'active' | 'frozen' | 'archived' | 'deleted';
    effectiveWriteAccess: 'writable' | 'read_only' | 'unknown';
    isDefault?: boolean;
    planTier?: string | null;
  }>;
}

type Runtime = { session: Session; context: WorkspaceCollabContext | null };
type Selection = Pick<WorkspaceDirectoryItem, 'workspaceId' | 'workspaceMemberId'>;
const ACCOUNT_CHANGED = 'motion:account-changed';

async function fetchDesignSession(signal?: AbortSignal): Promise<DesignSessionPayload> {
  const host = workbenchHost();
  const path = '/api/design/session';
  const init: RequestInit = { credentials: 'include', cache: 'no-store', signal };
  const response = await (host ? host.fetch(host.apiPrefix + path, init) : fetch(path, init));
  if (!response.ok) {
    throw new DesignCloudApiError(response.status, 'SESSION_REQUEST_FAILED', path, false, false);
  }
  return (await response.json()) as DesignSessionPayload;
}

export function useRevokedDraft(text: string | undefined, user: string | null | undefined, workspace: string | undefined) {
  const register = useContext(DraftRecoveryContext);
  useLayoutEffect(() => {
    if (!register || !user || !workspace || !text) return;
    return register(async () => {
      const next = await fetchDesignSession();
      if (!next.authenticated || next.user?.appUserId !== user || !next.workspaces?.length) return null;
      if (next.workspaces.some(item => item.workspaceId === workspace)) return null;
      return next.workspaces.some(item => item.workspaceId === next.activeWorkspaceId && item.workspaceType === 'personal')
        ? text : null;
    });
  }, [register, text, user, workspace]);
}

function toDirectoryItem(
  ws: NonNullable<DesignSessionPayload['workspaces']>[number],
): WorkspaceDirectoryItem {
  return {
    workspaceId: ws.workspaceId,
    workspaceName: ws.workspaceName,
    workspaceType: ws.workspaceType,
    workspaceMemberId: ws.workspaceMemberId,
    role: ws.role,
    memberStatus: 'active',
    lifecycleState: ws.lifecycleState,
    effectiveWriteAccess: ws.effectiveWriteAccess,
    isDefault: ws.isDefault,
    planTier: ws.planTier,
  };
}

function buildWorkspaceSettingsUrl(base: string | null | undefined, workspaceId: string): string | null {
  if (!base?.trim()) return null;
  try {
    const url = new URL(base.trim());
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    url.pathname = url.pathname.replace(/\/settings\/?$/, '').replace(/\/?$/, '/settings');
    url.search = new URLSearchParams({ workspaceId }).toString();
    url.hash = '';
    return url.href;
  } catch {
    return null;
  }
}

function toCollabContext(
  payload: DesignSessionPayload,
  ws: NonNullable<DesignSessionPayload['workspaces']>[number],
): WorkspaceCollabContext {
  const writable = ws.effectiveWriteAccess === 'writable' && ws.lifecycleState === 'active';
  return {
    authFlow: 'browser_oidc',
    workspaceId: ws.workspaceId,
    workspaceName: ws.workspaceName,
    workspaceType: ws.workspaceType,
    workspaceMemberId: ws.workspaceMemberId,
    appUserId: payload.user?.appUserId ?? null,
    selfAvatarUrl: payload.user?.avatarUrl ?? null,
    role: ws.role,
    memberStatus: 'active',
    lifecycleState: ws.lifecycleState,
    effectiveWriteAccess: ws.effectiveWriteAccess,
    isDefault: ws.isDefault,
    planTier: ws.planTier,
    amrConsoleUrl: payload.amrConsoleUrl ?? null,
    workspaceSettingsUrl: buildWorkspaceSettingsUrl(payload.amrConsoleUrl, ws.workspaceId),
    permissions: {
      canShareProjects: writable,
      canWriteSyncedFiles: writable,
      canManageMembers: ws.role === 'owner' || ws.role === 'admin',
      canManageBilling: ws.role === 'owner' || ws.role === 'admin',
      canInviteMembers: ws.role === 'owner' || ws.role === 'admin',
    },
  };
}

export async function cloudDirectory(signal?: AbortSignal): Promise<WorkspaceDirectoryItem[]> {
  const payload = await fetchDesignSession(signal);
  if (!payload.authenticated || !Array.isArray(payload.workspaces)) return [];
  return payload.workspaces
    .filter(row => row.lifecycleState !== 'deleted' && row.workspaceId?.trim())
    .map(toDirectoryItem);
}

export function useCloudWorkspaceSession(options: { shouldHoldRevokedWorkspace?: () => boolean } = {}) {
  const [runtime, setRuntime] = useState<Runtime | null>();
  const [failed, setFailed] = useState(false);
  const [workspaceRevoked, setWorkspaceRevoked] = useState(false);
  const [recovering, setRecovering] = useState(false);
  const current = useRef<Runtime | null | undefined>(undefined);
  const epoch = useRef(0);
  const selectionEvent = useRef<Event | null>(null);
  const shouldHold = useRef(options.shouldHoldRevokedWorkspace);
  shouldHold.current = options.shouldHoldRevokedWorkspace;

  const refresh = useCallback(async () => {
    const generation = ++epoch.current;
    try {
      const payload = await fetchDesignSession();
      if (generation !== epoch.current) return;
      if (!payload.authenticated) {
        const next: Runtime = {
          session: { authenticated: false, mode: 'oidc', pilotEnabled: false },
          context: null,
        };
        current.current = next;
        setFailed(false);
        setWorkspaceRevoked(false);
        setRecovering(false);
        setRuntime(next);
        return;
      }

      const workspaces = payload.workspaces ?? [];
      const activeWs =
        workspaces.find(w => w.workspaceId === payload.activeWorkspaceId) ?? workspaces[0] ?? null;

      // The server can recover to a personal workspace before the editor has discarded
      // its draft. Keep the current ProjectSession key, but revoke access immediately.
      const previous = current.current?.context;
      const sameAccount = Boolean(previous?.appUserId && previous.appUserId === payload.user?.appUserId);
      const changed = Boolean(
        previous &&
          (previous.workspaceId !== activeWs?.workspaceId ||
            previous.workspaceMemberId !== activeWs?.workspaceMemberId),
      );
      if (sameAccount && changed && shouldHold.current?.()) {
        const retained = workspaces.some(
          ws =>
            ws.workspaceId === previous!.workspaceId &&
            ws.workspaceMemberId === previous!.workspaceMemberId &&
            ws.lifecycleState === 'active',
        );
        setWorkspaceRevoked(!retained);
        return;
      }

      const next: Runtime = {
        session: {
          authenticated: true,
          mode: 'oidc',
          email: payload.user?.email ?? undefined,
          credentialRevision: payload.user?.appUserId || '1',
          pilotEnabled: false,
        },
        context: activeWs ? toCollabContext(payload, activeWs) : null,
      };
      current.current = next;
      setFailed(false);
      setWorkspaceRevoked(false);
      setRecovering(false);
      setRuntime(next);
    } catch {
      if (generation !== epoch.current) return;
      setFailed(true);
    }
  }, []);

  useEffect(() => {
    void refresh();
    const onAccountChange = (event: Event) => {
      if (event !== selectionEvent.current) void refresh();
    };
    window.addEventListener(ACCOUNT_CHANGED, onAccountChange);
    window.addEventListener('focus', onAccountChange);
    return () => {
      window.removeEventListener(ACCOUNT_CHANGED, onAccountChange);
      window.removeEventListener('focus', onAccountChange);
    };
  }, [refresh]);

  const select = useCallback(
    async (selection: Selection, signal?: AbortSignal) => {
      const host = workbenchHost();
      const path = '/api/design/workspaces/select';
      const init: RequestInit = {
        method: 'POST',
        credentials: 'include',
        cache: 'no-store',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ workspaceId: selection.workspaceId }),
        signal,
      };
      const response = await (host ? host.fetch(host.apiPrefix + path, init) : fetch(path, init));
      if (!response.ok) {
        throw new DesignCloudApiError(response.status, 'WORKSPACE_SELECT_FAILED', path, false, false);
      }
      // The shared session has changed. Invalidate the shell's task list immediately,
      // but let this switcher await its own refresh without duplicating the request.
      selectionEvent.current = new Event(ACCOUNT_CHANGED);
      window.dispatchEvent(selectionEvent.current);
      selectionEvent.current = null;
      await refresh();
    },
    [refresh],
  );

  const logout = useCallback(async () => {
    await logoutDesignSession();
    await refresh();
  }, [refresh]);

  return {
    runtime,
    failed,
    workspaceRevoked,
    recovering,
    refresh,
    select,
    logout,
  };
}
