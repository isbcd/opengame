import { Hono, type Context, type MiddlewareHandler } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { ContentfulStatusCode } from 'hono/utils/http-status';
import { isUuid } from '../../shared/project-validation.ts';
import type { ChannelCreateInput, ChannelSimulateInput, ChannelUpdateInput } from '../../shared/channels.ts';
import { hasMinRole, hasScope } from '../contracts/auth.ts';
import { getAuthContext, type AuthEnv } from '../auth/middleware.ts';
import { CloudError, isCloudError } from '../contracts/errors.ts';
import type { RateLimiter } from '../infra/redis.ts';
import type { ChannelService } from './service.ts';

function requireChannelWrite(c: Context<AuthEnv>) {
  const auth = getAuthContext(c);
  if (!hasScope(auth, 'projects:write')) {
    throw new CloudError('FORBIDDEN', 'Write scope is required to manage channels.', { status: 403 });
  }
  if (!hasMinRole(auth, 'editor')) {
    throw new CloudError('FORBIDDEN', 'Editor role or higher is required to manage channels.', { status: 403 });
  }
  if (auth.effectiveWriteAccess !== undefined && auth.effectiveWriteAccess !== 'writable') {
    throw new CloudError('FORBIDDEN', 'Workspace is currently read-only.', { status: 403 });
  }
  return { workspaceId: auth.workspaceId, ownerId: auth.userId };
}

function requireChannelRead(c: Context<AuthEnv>) {
  const auth = getAuthContext(c);
  if (!hasScope(auth, 'projects:read')) {
    throw new CloudError('FORBIDDEN', 'Read scope is required to view channels.', { status: 403 });
  }
  return { workspaceId: auth.workspaceId, ownerId: auth.userId };
}

function assertUuidParam(id: string, label = 'channelId'): string {
  if (!isUuid(id)) {
    throw new CloudError('INVALID_ARGUMENT', `${label} must be a valid UUID.`, { status: 400 });
  }
  return id;
}

async function readJsonObject(c: Context<AuthEnv>): Promise<Record<string, unknown>> {
  let parsed: unknown;
  try {
    parsed = JSON.parse((await c.req.text()) || '{}');
  } catch {
    throw new CloudError('INVALID_ARGUMENT', 'Expected a valid JSON body.', { status: 400 });
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new CloudError('INVALID_ARGUMENT', 'Expected a JSON object.', { status: 400 });
  }
  return parsed as Record<string, unknown>;
}

export type ChannelRoutesDeps = {
  service?: ChannelService;
  auth: MiddlewareHandler<AuthEnv>;
  rateLimiter?: Pick<RateLimiter, 'consume'>;
};

export function createChannelRoutes(deps: ChannelRoutesDeps): Hono<AuthEnv> {
  const app = new Hono<AuthEnv>();

  app.onError((err, c) => {
    if (isCloudError(err)) {
      return c.json(err.toJSON(), err.status as ContentfulStatusCode);
    }
    console.error('[channels] Unhandled route error:', err);
    return c.json(
      { code: 'INTERNAL_ERROR', error: 'Channel request failed.' },
      500,
    );
  });

  // Public webhook ingress: authenticated cryptographically by each platform adapter.
  app.all(
    '/webhook/:channelId',
    bodyLimit({
      maxSize: 1024 * 1024,
      onError: (c) => c.json({ code: 'PAYLOAD_TOO_LARGE', error: 'Webhook payload exceeds 1 MiB.' }, 413),
    }),
    async (c) => {
      if (!deps.service) {
        return c.json({ code: 'SERVICE_UNAVAILABLE', error: 'Channels are not enabled on this server.' }, 503);
      }
      const channelId = c.req.param('channelId');
      if (!isUuid(channelId)) {
        return c.json({ code: 'NOT_FOUND', error: 'Channel not found.' }, 404);
      }
      if (deps.rateLimiter) {
        const check = await deps.rateLimiter.consume(`channel:webhook:${channelId}`, 120, 60_000).catch(() => ({ allowed: true }));
        if (!check.allowed) {
          return c.json({ code: 'RATE_LIMITED', error: 'Too many webhook events.' }, 429);
        }
      }
      const headers: Record<string, string | undefined> = {};
      c.req.raw.headers.forEach((value, key) => {
        headers[key.toLowerCase()] = value;
      });
      const query: Record<string, string | undefined> = {};
      const url = new URL(c.req.url);
      url.searchParams.forEach((value, key) => {
        query[key] = value;
      });
      const rawBody = c.req.method === 'GET' || c.req.method === 'HEAD' ? '' : await c.req.text();
      const result = await deps.service.handleWebhook(channelId, {
        method: c.req.method,
        headers,
        query,
        rawBody,
      });
      const responseHeaders = new Headers(result.headers ?? { 'Content-Type': 'application/json' });
      responseHeaders.set('Cache-Control', 'no-store');
      return new Response(result.body, {
        status: result.status,
        headers: responseHeaders,
      });
    },
  );

  // Authenticated management API
  const authed = new Hono<AuthEnv>();
  authed.use('*', deps.auth, async (c, next) => {
    c.header('Cache-Control', 'no-store');
    if (!deps.service) {
      throw new CloudError('SERVICE_UNAVAILABLE', 'Channels are not available on this server.', { status: 503 });
    }
    await next();
  });
  authed.use('*', bodyLimit({
    maxSize: 64 * 1024,
    onError: (c) => c.json({ code: 'PAYLOAD_TOO_LARGE', error: 'Request exceeds 64 KiB.' }, 413),
  }));

  authed.get('/', async (c) => {
    const owner = requireChannelRead(c);
    return c.json(await deps.service!.list(owner));
  });

  authed.post('/', async (c) => {
    const owner = requireChannelWrite(c);
    const body = (await readJsonObject(c)) as unknown as ChannelCreateInput;
    const created = await deps.service!.create(owner, body);
    return c.json(created, 201);
  });

  authed.post('/test', async (c) => {
    const owner = requireChannelWrite(c);
    const body = (await readJsonObject(c)) as unknown as ChannelCreateInput;
    return c.json(await deps.service!.testDraft(owner, body));
  });

  authed.post('/wechat/qr', async (c) => {
    const owner = requireChannelWrite(c);
    const body = await readJsonObject(c);
    const session = await deps.service!.startWechatQr(owner, {
      baseUrl: typeof body.baseUrl === 'string' ? body.baseUrl : undefined,
      channelId: typeof body.channelId === 'string' && isUuid(body.channelId) ? body.channelId : undefined,
    });
    return c.json({ session }, 201);
  });

  authed.get('/wechat/qr/:sessionId', async (c) => {
    const owner = requireChannelRead(c);
    const sessionId = c.req.param('sessionId');
    const session = await deps.service!.pollWechatQr(owner, sessionId);
    return c.json({ session });
  });

  authed.get('/:id', async (c) => {
    const owner = requireChannelRead(c);
    return c.json(await deps.service!.get(owner, assertUuidParam(c.req.param('id'))));
  });

  authed.patch('/:id', async (c) => {
    const owner = requireChannelWrite(c);
    const body = (await readJsonObject(c)) as unknown as ChannelUpdateInput;
    return c.json(await deps.service!.update(owner, assertUuidParam(c.req.param('id')), body));
  });

  authed.delete('/:id', async (c) => {
    const owner = requireChannelWrite(c);
    return c.json(await deps.service!.remove(owner, assertUuidParam(c.req.param('id'))));
  });

  authed.post('/:id/test', async (c) => {
    const owner = requireChannelWrite(c);
    return c.json(await deps.service!.testSaved(owner, assertUuidParam(c.req.param('id'))));
  });

  authed.post('/:id/reconnect', async (c) => {
    const owner = requireChannelWrite(c);
    return c.json(await deps.service!.reconnect(owner, assertUuidParam(c.req.param('id'))));
  });

  authed.post('/:id/simulate', async (c) => {
    const owner = requireChannelWrite(c);
    const body = (await readJsonObject(c)) as unknown as ChannelSimulateInput;
    return c.json(await deps.service!.simulateMessage(owner, assertUuidParam(c.req.param('id')), body));
  });

  authed.get('/:id/sessions', async (c) => {
    const owner = requireChannelRead(c);
    return c.json(await deps.service!.listSessions(owner, assertUuidParam(c.req.param('id'))));
  });

  authed.get('/:id/messages', async (c) => {
    const owner = requireChannelRead(c);
    return c.json(await deps.service!.listMessages(owner, assertUuidParam(c.req.param('id'))));
  });

  authed.get('/:id/pairings', async (c) => {
    const owner = requireChannelRead(c);
    return c.json(await deps.service!.listPairings(owner, assertUuidParam(c.req.param('id'))));
  });

  authed.post('/:id/pairings/invite', async (c) => {
    const owner = requireChannelWrite(c);
    const body = await readJsonObject(c);
    return c.json(
      await deps.service!.createCollaboratorInvite(
        owner,
        assertUuidParam(c.req.param('id')),
        typeof body.note === 'string' ? body.note : undefined,
      ),
      201,
    );
  });

  authed.post('/:id/pairings/:pairingId/decide', async (c) => {
    const owner = requireChannelWrite(c);
    const id = assertUuidParam(c.req.param('id'));
    const pairingId = assertUuidParam(c.req.param('pairingId'), 'pairingId');
    const body = await readJsonObject(c);
    const approved = body.approved === true;
    return c.json(await deps.service!.decidePairing(owner, id, pairingId, approved));
  });

  app.route('/', authed);
  return app;
}
