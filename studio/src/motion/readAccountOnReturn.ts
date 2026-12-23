import { browserRequest } from './diagnosticRequests';
import type { CloudAccountSummary, CloudSummaryApiResponse } from './cloudAccountTypes';
import { gatewayRequest } from './gatewayClient';
import { DEFAULT_READ_TIMEOUT_MS, runWithRequestTimeout } from './requestTimeout';

function probeSession(guest: boolean, signal?: AbortSignal) {
  return runWithRequestTimeout(async requestSignal => {
    const response = await browserRequest(guest ? '/auth/session' : '/auth/me', {
      credentials: 'same-origin', cache: 'no-store', signal: requestSignal,
    });
    return { status: response.status, data: await response.json() };
  }, DEFAULT_READ_TIMEOUT_MS, signal);
}

function confirmsLogout(status: number, data: { errorCode?: string } | null) {
  return status === 401 && data?.errorCode === 'auth_required';
}

// Keep the second read inside the shared summary promise, including billing
// refreshes and silent retries. A gateway 401 alone cannot end the session.
export function requestHostedSummary(billing: boolean): Promise<CloudSummaryApiResponse> {
  const route = billing ? 'account/summary?refresh=true' : 'account/summary';
  return gatewayRequest<CloudSummaryApiResponse>(route).catch(async error => {
    if (error instanceof Error && 'status' in error && error.status === 401) {
      const { status, data } = await probeSession(false);
      if (confirmsLogout(status, data)) return { authenticated: false, authMode: 'oidc' as const };
    }
    throw error;
  });
}

export async function readAccountOnReturn(
  account: CloudAccountSummary | null,
  signal: AbortSignal,
  superseded: () => boolean,
): Promise<CloudSummaryApiResponse | 'signed-out' | null> {
  // Guests only need the boolean probe. Signed-in users can switch directly
  // between two sessions, so compare both IDs before trusting cached billing.
  const guest = account?.state === 'signed-out';
  const { status, data } = await probeSession(guest, signal);
  if (superseded()) return null;
  if (guest && status === 200 && data?.authenticated === false) return 'signed-out';
  if (!guest && confirmsLogout(status, data)) return 'signed-out';
  if (status !== 200 || data?.authenticated !== true) return null;
  if (!guest) {
    if (typeof data.user?.id !== 'string' || !data.user.id.trim()
      || typeof data.activeWorkspaceId !== 'string' || !data.activeWorkspaceId.trim()) return null;
    if (data.user.id === account?.userId && data.activeWorkspaceId === account?.activeWorkspace?.id) return null;
  }
  // Do not populate either shared cache until the response is verified and current.
  const raw = await gatewayRequest<CloudSummaryApiResponse>('account/summary?refresh=true', 'GET', undefined, { signal, suppressAuthRecovery: true });
  if (raw?.authenticated !== true || typeof raw.user?.id !== 'string' || !raw.user.id.trim()
    || typeof raw.activeWorkspace?.id !== 'string' || !raw.activeWorkspace.id.trim()) return null;
  if (!guest && (raw.user.id !== data.user.id || raw.activeWorkspace.id !== data.activeWorkspaceId)) return null;
  return raw;
}
