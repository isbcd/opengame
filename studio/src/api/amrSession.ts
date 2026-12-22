export interface AmrSessionTarget {
  readonly appUserId: string;
  readonly sessionId: string;
}

export type StudioSignoutOwner = Pick<AmrSessionTarget, 'appUserId'> & Partial<Pick<AmrSessionTarget, 'sessionId'>>;

interface AmrSessionResponse {
  readonly current?: unknown;
  readonly appUserId?: unknown;
  readonly sessionId?: unknown;
}

export const AMR_RESOLVE_TIMEOUT_MS = 2_000;
const AMR_SIGNOUT_TIMEOUT_MS = 5_000;

async function fetchWithTimeout(fetcher: typeof fetch, input: string, init: RequestInit, timeoutMs: number): Promise<Response> {
  const timeout = AbortSignal.timeout(timeoutMs);
  return fetcher(input, { ...init, signal: init.signal ? AbortSignal.any([init.signal, timeout]) : timeout });
}

function parseAmrSession(raw: unknown): AmrSessionTarget | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const payload = raw as AmrSessionResponse;
  const nested = payload.current && typeof payload.current === 'object' && !Array.isArray(payload.current)
    ? payload.current as AmrSessionResponse
    : payload;
  return typeof nested.appUserId === 'string' && nested.appUserId.trim() && typeof nested.sessionId === 'string' && nested.sessionId.trim()
    ? { appUserId: nested.appUserId, sessionId: nested.sessionId }
    : null;
}

export async function resolveAmrSession(fetcher: typeof fetch, origin: string, redirect?: RequestRedirect): Promise<{ target: AmrSessionTarget | null; failed: boolean }> {
  try {
    const response = await fetchWithTimeout(fetcher, `${origin}/api/auth/account/resolve`, {
      method: 'GET', credentials: 'include', cache: 'no-store', ...(redirect && { redirect }), headers: { Accept: 'application/json' },
    }, AMR_RESOLVE_TIMEOUT_MS);
    if (response.status === 401 || response.status === 404) return { target: null, failed: false };
    if (!response.ok) throw new Error(`AMR account resolve failed (${response.status})`);
    return { target: parseAmrSession(await response.json().catch(() => {
      // fail-open: malformed account data is treated as no current session.
      return null;
    })), failed: false };
  } catch (error) {
    console.warn('[auth] Failed to resolve AMR session during merged-site logout', error);
    return { target: null, failed: true };
  }
}

export async function postAmrSessionAction(
  fetcher: typeof fetch,
  origin: string,
  owner: AmrSessionTarget,
): Promise<Response> {
  return fetchWithTimeout(fetcher, `${origin}/api/auth/sign-out`, {
    method: 'POST', credentials: 'include', cache: 'no-store',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    keepalive: true,
    body: JSON.stringify({ expectedAppUserId: owner.appUserId, expectedSessionId: owner.sessionId }),
  }, AMR_SIGNOUT_TIMEOUT_MS);
}

export async function postMergedStudioLogout(fetcher: typeof fetch, url: string, owner: StudioSignoutOwner): Promise<void> {
  try {
    const response = await fetchWithTimeout(fetcher, url, {
      method: 'POST', credentials: 'include', cache: 'no-store', redirect: 'error', keepalive: true,
      headers: { 'x-expected-app-user-id': encodeURIComponent(owner.appUserId) },
    }, AMR_SIGNOUT_TIMEOUT_MS);
    if (!response.ok && response.status !== 409) console.warn(`[auth] Studio logout rejected (${response.status})`);
  } catch {
    console.warn('[auth] Studio logout unavailable');
  }
}

export async function postStudioLogout(fetcher: typeof fetch, owner: StudioSignoutOwner | null, requireConfirmation: boolean, signal?: AbortSignal) {
  const headers = owner ? { 'x-expected-app-user-id': encodeURIComponent(owner.appUserId) } : undefined;
  const response = await fetcher('/auth/logout', {
    method: 'POST', credentials: 'same-origin', ...(headers && { headers }), ...(signal && { signal }),
  });
  if (owner && response.status === 409) return 'conflict';
  if (!response.ok) throw new Error('Could not sign out');
  if (requireConfirmation) {
    const result = await response.json().catch(cause => { throw new Error('Could not sign out', { cause }); });
    if (result?.ok !== true) throw new Error('Could not sign out');
  }
  return 'confirmed';
}
