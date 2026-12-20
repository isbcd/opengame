export interface AmrSessionTarget {
  readonly appUserId: string;
  readonly sessionId: string;
}

interface AmrSessionResponse {
  readonly current?: unknown;
  readonly appUserId?: unknown;
  readonly sessionId?: unknown;
}

const AMR_SIGNOUT_TIMEOUT_MS = 5_000;

type AmrSessionAction = 'sign-out' | 'account-revoke';

async function fetchWithTimeout(fetcher: typeof fetch, input: string, init: RequestInit): Promise<Response> {
  const timeout = AbortSignal.timeout(AMR_SIGNOUT_TIMEOUT_MS);
  return fetcher(input, { ...init, signal: init.signal ? AbortSignal.any([init.signal, timeout]) : timeout });
}

function parseAmrSession(raw: unknown): AmrSessionTarget | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const payload = raw as AmrSessionResponse;
  const nested = payload.current && typeof payload.current === 'object' && !Array.isArray(payload.current)
    ? payload.current as AmrSessionResponse
    : payload;
  return typeof nested.appUserId === 'string' && nested.appUserId && typeof nested.sessionId === 'string' && nested.sessionId
    ? { appUserId: nested.appUserId, sessionId: nested.sessionId }
    : null;
}

export async function resolveAmrSession(fetcher: typeof fetch, origin: string): Promise<{ target: AmrSessionTarget | null; failed: boolean }> {
  try {
    const response = await fetchWithTimeout(fetcher, `${origin}/api/auth/account/resolve`, {
      method: 'GET', credentials: 'include', cache: 'no-store', headers: { Accept: 'application/json' },
    });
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
  action: AmrSessionAction,
  target: AmrSessionTarget,
): Promise<Response> {
  const endpoint = action === 'sign-out'
    ? `${origin}/api/auth/sign-out`
    : `${origin}/api/auth/account/revoke`;
  return fetchWithTimeout(fetcher, endpoint, {
    method: 'POST', credentials: 'include', cache: 'no-store',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    keepalive: true,
    body: JSON.stringify({ expectedAppUserId: target.appUserId, expectedSessionId: target.sessionId }),
  });
}
