import { createHash, randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Hono } from 'hono';
import { standaloneApiPrefix } from '../../shared/api-prefix.ts';
import { cloudPrefix, workspaceHeader } from '../../shared/cloud-contracts.ts';

export const DEV_BROWSER_COOKIE_NAME = 'opentv_dev_session';
export const DEV_SHELL_PREFIX = '/dev-shell';
export const DEV_AUTH_PREFIX = '/auth';
export const DEFAULT_DEV_PLATFORM_PORT = 18747;

export interface LocalWorkspace {
  id: string;
  name: string;
  memberId: string;
  role: 'owner' | 'admin' | 'editor' | 'viewer';
  amrRole: 'owner' | 'admin' | 'member';
}

export interface LocalShellState {
  authUserId: string;
  appUserId: string;
  displayName: string;
  email: string;
  activeWorkspaceId: string;
  workspaces: LocalWorkspace[];
}

export interface DevPlatformCliOptions {
  port: number;
  noDocker: boolean;
  noSeed: boolean;
  help: boolean;
}

export function defaultLocalShellState(): LocalShellState {
  return {
    authUserId: 'local-dev-user',
    appUserId: 'local-dev-app-user',
    displayName: 'Local Dev',
    email: 'dev@opentv.local',
    activeWorkspaceId: 'ws-local-dev',
    workspaces: [
      {
        id: 'ws-local-dev',
        name: 'Local TV Studio',
        memberId: 'mem-local-dev',
        role: 'owner',
        amrRole: 'owner',
      },
      {
        id: 'ws-local-team',
        name: 'Local Team Studio',
        memberId: 'mem-local-team',
        role: 'admin',
        amrRole: 'admin',
      },
    ],
  };
}

export function parseDevPlatformArgs(argv: readonly string[]): DevPlatformCliOptions {
  const options: DevPlatformCliOptions = {
    port: DEFAULT_DEV_PLATFORM_PORT,
    noDocker: false,
    noSeed: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      options.help = true;
    } else if (arg === '--no-docker') {
      options.noDocker = true;
    } else if (arg === '--no-seed') {
      options.noSeed = true;
    } else if (arg === '--port' || arg === '--web-port') {
      const next = argv[++i];
      const port = Number(next);
      if (!Number.isInteger(port) || port < 1024 || port > 65535) {
        throw new Error(`Invalid port: ${next ?? '(missing)'}`);
      }
      options.port = port;
    } else if (arg.startsWith('--port=') || arg.startsWith('--web-port=')) {
      const value = arg.slice(arg.indexOf('=') + 1);
      const port = Number(value);
      if (!Number.isInteger(port) || port < 1024 || port > 65535) {
        throw new Error(`Invalid port: ${value}`);
      }
      options.port = port;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return options;
}

/**
 * Strip developer browser cookies on loopback API calls and only attach the
 * local backend `__Host-opentv` cookie when the request presents the expected
 * loopback browser cookie. Mirrors open-design's dev-platform session boundary.
 */
export function isolateSession(
  req: IncomingMessage,
  browserCookie: string,
  backendCookie: string,
): boolean {
  const cookieHeader = req.headers.cookie ?? '';
  const matched = cookieHeader
    .split(';')
    .some(pair => pair.trim() === browserCookie);

  delete req.headers.cookie;
  if (req.headersDistinct) delete req.headersDistinct.cookie;
  if (Array.isArray(req.rawHeaders)) {
    for (let i = req.rawHeaders.length - 2; i >= 0; i -= 2) {
      if (req.rawHeaders[i]?.toLowerCase() === 'cookie') {
        req.rawHeaders.splice(i, 2);
      }
    }
  }

  if (matched) {
    req.headers.cookie = backendCookie;
    if (req.headersDistinct) req.headersDistinct.cookie = [backendCookie];
    if (Array.isArray(req.rawHeaders)) {
      req.rawHeaders.push('Cookie', backendCookie);
    }
  }
  return matched;
}

export function isAllowedLoopbackRequest(req: IncomingMessage, origin: URL): boolean {
  const remote = req.socket?.remoteAddress;
  if (remote && !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(remote)) {
    return false;
  }
  if (req.headers.host !== origin.host) return false;
  const reqOrigin = req.headers.origin;
  if (reqOrigin !== undefined && reqOrigin !== origin.origin) return false;
  return true;
}

export function buildShellAccountSummary(state: LocalShellState) {
  const active =
    state.workspaces.find(ws => ws.id === state.activeWorkspaceId) ?? state.workspaces[0];
  return {
    authenticated: true,
    authMode: 'dev',
    user: {
      id: state.authUserId,
      appUserId: state.appUserId,
      displayName: state.displayName,
      email: state.email,
    },
    activeWorkspace: active
      ? { id: active.id, name: active.name, role: active.role }
      : undefined,
    workspaces: state.workspaces.map(ws => ({ id: ws.id, name: ws.name })),
    billing: {
      plan: 'pro',
      balanceUsd: '100.00',
      mediaEntitlement: 'included',
    },
  };
}

function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        resolve(parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {});
      } catch (error) {
        reject(error);
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res: ServerResponse, status: number, payload: unknown) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': String(Buffer.byteLength(body)),
  });
  res.end(body);
}

/**
 * Handles the platform shell's `/dev-shell/*` and `/auth/logout` endpoints locally
 * so the shell mounts with a signed-in synthetic user and never calls production
 * Motion, AMR, or external telemetry endpoints.
 */
export async function handleLocalShellService(
  req: IncomingMessage,
  res: ServerResponse,
  state: LocalShellState,
  onWorkspaceSwitch?: (workspaceId: string) => Promise<void>,
): Promise<boolean> {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  const path = url.pathname;

  if (path === `${DEV_SHELL_PREFIX}/account/summary` && req.method === 'GET') {
    sendJson(res, 200, buildShellAccountSummary(state));
    return true;
  }

  if (path === `${DEV_SHELL_PREFIX}/account/workspaces/switch` && req.method === 'POST') {
    let body: Record<string, unknown>;
    try {
      body = await readJsonBody(req);
    } catch {
      // Malformed JSON request body from client.
      sendJson(res, 400, { error: 'Invalid JSON' });
      return true;
    }
    const workspaceId = typeof body.workspaceId === 'string' ? body.workspaceId : '';
    const target = state.workspaces.find(ws => ws.id === workspaceId);
    if (!target) {
      sendJson(res, 404, { error: 'Workspace not found' });
      return true;
    }
    state.activeWorkspaceId = target.id;
    if (onWorkspaceSwitch) await onWorkspaceSwitch(target.id);
    sendJson(res, 200, { ok: true, activeWorkspace: { id: target.id, name: target.name, role: target.role } });
    return true;
  }

  if (
    (path === `${DEV_SHELL_PREFIX}/models` || path === `${DEV_SHELL_PREFIX}/models/catalog`) &&
    req.method === 'GET'
  ) {
    sendJson(res, 200, {
      mode: 'mock',
      models: [
        {
          provider: 'opendesign',
          modelId: 'nano-banana-3-lite',
          label: 'Nano Banana 3 Lite (Local Stub)',
          modality: 'image',
          enabled: true,
        },
        {
          provider: 'opendesign',
          modelId: 'happywan-lite',
          label: 'HappyWan Lite (Local Stub)',
          modality: 'video',
          enabled: true,
        },
      ],
      defaults: {
        image: 'opendesign:nano-banana-3-lite',
        video: 'opendesign:happywan-lite',
      },
    });
    return true;
  }

  if (path === `${DEV_SHELL_PREFIX}/tracking`) {
    if (req.method === 'GET') {
      sendJson(res, 200, { enabled: false });
    } else {
      res.writeHead(204).end();
    }
    return true;
  }

  if (path === `${DEV_SHELL_PREFIX}/diagnostics/events` && req.method === 'POST') {
    res.writeHead(204).end();
    return true;
  }

  if (path === `${DEV_AUTH_PREFIX}/logout` && req.method === 'POST') {
    sendJson(res, 200, { ok: true });
    return true;
  }

  if (path === '/od-notifications-sw.js') {
    res.writeHead(404).end();
    return true;
  }

  return false;
}

export function createSyntheticAmrApp(options: {
  internalToken: string;
  state: LocalShellState;
  issuerOrigin: string;
}) {
  const app = new Hono();
  const tasks = new Map<string, { taskId: string; status: string; fingerprint: string }>();

  app.get('/.well-known/openid-configuration', c =>
    c.json({
      issuer: options.issuerOrigin,
      authorization_endpoint: `${options.issuerOrigin}/oauth/authorize`,
      token_endpoint: `${options.issuerOrigin}/oauth/token`,
      id_token_signing_alg_values_supported: ['HS256'],
    }),
  );

  app.use(`${standaloneApiPrefix}/*`, async (c, next) => {
    if (c.req.header('x-internal-token') !== options.internalToken) {
      return c.json({ error: 'Unauthorized' }, 401);
    }
    await next();
  });

  app.get(`${standaloneApiPrefix}/internal/identity/:authUserId`, c => {
    const authUserId = c.req.param('authUserId');
    if (authUserId !== options.state.authUserId) {
      return c.json({ error: 'Not found' }, 404);
    }
    const requested = c.req.query('workspaceId');
    const ws = requested
      ? options.state.workspaces.find(item => item.id === requested)
      : options.state.workspaces.find(item => item.id === options.state.activeWorkspaceId) ??
        options.state.workspaces[0];
    if (!ws) return c.json({ error: 'Forbidden' }, 403);
    return c.json({
      active: true,
      status: 'active',
      accessRevokedAt: null,
      authUserId: options.state.authUserId,
      appUserId: options.state.appUserId,
      workspace: {
        workspaceId: ws.id,
        workspaceMemberId: ws.memberId,
        role: ws.amrRole,
        lifecycleState: 'active',
        effectiveWriteAccess: 'writable',
      },
    });
  });

  app.post(`${standaloneApiPrefix}/v1/media/videos/tasks`, async c => {
    const raw = await c.req.text();
    const fingerprint = createHash('sha256').update(raw).digest('hex');
    const existing = tasks.get(fingerprint);
    if (existing) {
      return c.json({ taskId: existing.taskId, status: existing.status });
    }
    const taskId = `local-task-${randomUUID().slice(0, 8)}`;
    const record = { taskId, status: 'queued', fingerprint };
    tasks.set(fingerprint, record);
    return c.json({ taskId, status: 'queued' }, 202);
  });

  app.get(`${standaloneApiPrefix}/v1/media/videos/tasks`, c => {
    const fp = c.req.query('fingerprint');
    if (!fp) return c.json({ tasks: [] });
    const record = tasks.get(fp);
    return c.json({ tasks: record ? [record] : [] });
  });

  return app;
}

export function isCloudApiPath(pathname: string): boolean {
  return pathname === cloudPrefix || pathname.startsWith(`${cloudPrefix}/`);
}

export function isDocumentShellPath(pathname: string): boolean {
  return pathname === '/' || pathname === '/opentv' || pathname.startsWith('/opentv/');
}

export function ensureWorkspaceHeader(req: IncomingMessage, workspaceId: string) {
  if (!req.headers[workspaceHeader]) {
    req.headers[workspaceHeader] = workspaceId;
  }
}
