import type { Context } from 'hono';

function parseBasicClientAuth(header: string | undefined): { clientId: string; clientSecret: string } | null {
  if (!header || !header.startsWith('Basic ')) return null;
  try {
    const decoded = Buffer.from(header.slice(6).trim(), 'base64').toString('utf8');
    const sep = decoded.indexOf(':');
    if (sep <= 0) return null;
    return {
      clientId: decodeURIComponent(decoded.slice(0, sep)),
      clientSecret: decodeURIComponent(decoded.slice(sep + 1)),
    };
  } catch {
    // fail-open: malformed client credentials are handled as an unauthenticated request.
    return null;
  }
}

/**
 * The fields of a `POST /oauth/token` request and the client it names (HTTP Basic or body credentials).
 * Hono caches the body, so the request can be read again by a later handler.
 */
export async function readOAuthTokenRequest(c: Context): Promise<{
  body: Record<string, string>;
  clientId?: string;
  clientSecret?: string;
}> {
  const contentType = c.req.header('content-type') ?? '';
  const body: Record<string, string> = {};
  if (contentType.includes('application/json')) {
    const raw = (await c.req.json().catch(() => {
      // fail-open: malformed optional JSON is treated as an empty token request.
      return {};
    })) as Record<string, unknown>;
    for (const [k, v] of Object.entries(raw)) {
      if (typeof v === 'string') body[k] = v;
    }
  } else {
    const params = new URLSearchParams(await c.req.text());
    for (const [k, v] of params.entries()) body[k] = v;
  }
  const basic = parseBasicClientAuth(c.req.header('authorization'));
  return { body, clientId: basic?.clientId ?? body.client_id, clientSecret: basic?.clientSecret ?? body.client_secret };
}
