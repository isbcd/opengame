import type { HttpBindings } from '@hono/node-server';
import { Hono, type Context, type MiddlewareHandler } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import {
  HTML_COMMUNITY_CATEGORIES,
  HTML_COMMUNITY_REACTIONS,
  HTML_COMMUNITY_SORT_MODES,
  HTML_COMMUNITY_VISIBILITIES,
  HTML_PROFILE_COVER_PRESETS,
  type HtmlCommunityCategory,
  type HtmlCommunitySortMode,
} from '../../shared/html-community.ts';
import type { AuthEnv } from '../auth/middleware.ts';
import { parseCookies, readBrowserSessionToken } from '../auth/session.ts';
import type { AuthStore } from '../auth/store.ts';
import { hasMinRole, hasScope, isWorkspaceWritable } from '../contracts/auth.ts';
import { buildGamePlayCsp } from '../infra/game-play-csp.ts';
import { resolveTrustedClientIp, type WindowedRateLimiter } from '../infra/request-rate-limit.ts';
import {
  HtmlCommunityCloudError,
  type HtmlCloudViewer,
  type HtmlCommunityCloudService,
} from '../services/html-community-cloud.ts';

const safeUrlSchema = z
  .string()
  .trim()
  .min(1)
  .max(1024)
  .refine((u) => /^https:\/\//i.test(u) || (u.startsWith('/') && !u.startsWith('//')), {
    message: 'URL must be an https:// URL or relative path',
  });

const submissionBodySchema = z
  .object({
    submissionId: z.string().trim().max(128).optional(),
    targetKind: z.enum(['design', 'game', 'html', 'motion']).optional(),
    targetId: z.string().trim().max(128).optional(),
    filePath: z.string().trim().max(512).optional(),
    slug: z.string().trim().max(128).optional(),
    title: z.string().trim().min(1).max(160).optional(),
    description: z.string().trim().max(2000).optional(),
    category: z.enum(HTML_COMMUNITY_CATEGORIES).optional(),
    tags: z.array(z.string().trim().max(48)).max(12).optional(),
    shareUrl: safeUrlSchema.optional(),
    previewUrl: safeUrlSchema.optional(),
    coverUrl: safeUrlSchema.nullish(),
    visibility: z.enum(HTML_COMMUNITY_VISIBILITIES).optional(),
    allowRemix: z.boolean().optional(),
    sourceRepoUrl: safeUrlSchema.nullish(),
    sourceLicense: z.string().trim().max(64).nullish(),
  })
  .refine((data) => Boolean(data.submissionId || (data.title && data.shareUrl)), {
    message: 'Either submissionId or both title and shareUrl are required',
  });

const interactBodySchema = z.object({
  action: z.enum(['view', 'dwell', 'like', 'reaction', 'bookmark', 'remix', 'share', 'comment', 'not_interested']),
  on: z.boolean().optional(),
  reaction: z.enum(HTML_COMMUNITY_REACTIONS).optional(),
  dwellMs: z.number().finite().min(0).max(3_600_000).optional(),
});

const commentBodySchema = z.object({
  body: z.string().trim().min(1).max(2000),
  parentId: z.string().trim().max(128).nullish(),
  anchor: z
    .object({
      x: z.number().finite().min(0).max(100),
      y: z.number().finite().min(0).max(100),
      label: z.string().trim().max(64).optional(),
    })
    .nullish(),
});

const profilePatchSchema = z.object({
  displayName: z.string().trim().min(1).max(64).optional(),
  handle: z.string().trim().min(1).max(32).optional(),
  bio: z.string().trim().max(280).optional(),
  website: safeUrlSchema.nullish(),
  avatarUrl: safeUrlSchema.nullish(),
  coverUrl: safeUrlSchema.nullish(),
  coverPreset: z.enum(HTML_PROFILE_COVER_PRESETS).optional(),
});

const profileMediaSchema = z.object({
  kind: z.enum(['avatar', 'cover']),
  dataBase64: z.string().min(1).max(6_000_000),
  mime: z.string().trim().min(1).max(64),
});

const followsPatchSchema = z.object({
  category: z.enum(HTML_COMMUNITY_CATEGORIES).optional(),
  topic: z.string().trim().max(64).optional(),
  authorId: z.string().trim().max(128).optional(),
  on: z.boolean().optional(),
  resetRecommendations: z.boolean().optional(),
});

const moderateBodySchema = z.object({
  decision: z.enum(['approved', 'featured', 'rejected', 'pending']),
  reason: z.string().trim().max(500).nullish(),
});

export function buildHtmlCommunitySandboxCsp(options: {
  itemId: string;
  playOrigin: string;
  frameAncestors: string;
  isolatedPreview: boolean;
}): string {
  return buildGamePlayCsp({
    gameId: options.itemId,
    isEntry: true,
    isolatedPreview: options.isolatedPreview,
    playOrigin: options.playOrigin,
    frameAncestors: options.frameAncestors,
  });
}

function handleRouteError(c: Context, err: unknown) {
  if (err instanceof HtmlCommunityCloudError) {
    return c.json(
      { error: { code: err.code, message: err.message } },
      err.status as 400 | 401 | 403 | 404 | 409 | 413 | 500,
    );
  }
  return c.json({ error: { code: 'INTERNAL_ERROR', message: 'HTML Community request failed' } }, 500);
}

const requireWriteAccess: MiddlewareHandler<AuthEnv> = async (c, next) => {
  const auth = c.get('auth');
  if (!auth) {
    return c.json({ error: { code: 'UNAUTHORIZED', message: 'Authentication required' } }, 401);
  }
  if (!hasScope(auth, 'projects:write')) {
    return c.json({ error: { code: 'INSUFFICIENT_SCOPE', message: "Missing required scope 'projects:write'" } }, 403);
  }
  if (!hasMinRole(auth, 'editor') || !isWorkspaceWritable(auth)) {
    return c.json({ error: { code: 'FORBIDDEN', message: 'Write access is required for this operation' } }, 403);
  }
  return next();
};

export function createHtmlCommunityRoutes(deps: {
  service: HtmlCommunityCloudService;
  authenticate: MiddlewareHandler<AuthEnv>;
  authStore: Pick<AuthStore, 'findUserById'>;
  limiter: Pick<WindowedRateLimiter, 'allow'>;
  trustProxyHops: number;
  playOrigin: string;
  frameAncestors: string;
  isolatedPreview?: boolean;
}) {
  const app = new Hono<AuthEnv>();

  const optionalAuth: MiddlewareHandler<AuthEnv> = async (c, next) => {
    const hasAuthHeader = c.req.header('authorization') !== undefined;
    const hasCookieSession = Boolean(readBrowserSessionToken(parseCookies(c.req.header('cookie'))));
    if (hasAuthHeader) {
      return deps.authenticate(c, next);
    }
    if (hasCookieSession) {
      // Degrade stale/revoked browser session cookies to guest on public routes instead of 401.
      let passed = false;
      try {
        const res = await deps.authenticate(c, async () => {
          passed = true;
          await next();
        });
        if (passed) return res;
        if (res && res.status === 401) {
          c.set('auth', undefined as unknown as AuthEnv['Variables']['auth']);
          return next();
        }
        return res;
      } catch {
        c.set('auth', undefined as unknown as AuthEnv['Variables']['auth']);
        return next();
      }
    }
    return next();
  };

  async function resolveViewer(c: Context<AuthEnv>): Promise<HtmlCloudViewer> {
    const auth = c.get('auth');
    if (!auth) {
      return { userId: null, displayName: 'Guest', handle: 'guest', signedIn: false };
    }
    const user = await deps.authStore.findUserById(auth.userId).catch(() => null);
    const userId = auth.appUserId ?? user?.appUserId ?? auth.userId;
    const displayName = user?.displayName ?? auth.displayName ?? auth.email?.split('@')[0] ?? 'Creator';
    const handle = (user?.email ?? auth.email ?? displayName)
      .split('@')[0]
      .toLowerCase()
      .replace(/[^a-z0-9._-]/g, '')
      .slice(0, 32) || 'creator';
    return {
      userId,
      displayName,
      handle,
      email: user?.email ?? auth.email ?? null,
      plan: user?.planTier ?? null,
      avatarUrl: null,
      signedIn: true,
    };
  }

  async function checkWriteLimit(c: Context<AuthEnv>, bucket: string, limit: number): Promise<boolean> {
    const auth = c.get('auth');
    const ip = resolveTrustedClientIp(c.req.raw.headers, {
      trustProxyHops: deps.trustProxyHops,
      fallback: (c.env as Partial<HttpBindings> | undefined)?.incoming?.socket?.remoteAddress ?? 'unknown',
    });
    return deps.limiter.allow(bucket, auth ? `user:${auth.userId}` : `ip:${ip}`, {
      perKeyLimit: limit,
      windowMs: 60_000,
    });
  }

  app.get('/feed', optionalAuth, async (c) => {
    try {
      const viewer = await resolveViewer(c);
      const rawSort = c.req.query('sort');
      const sort: HtmlCommunitySortMode =
        rawSort && (HTML_COMMUNITY_SORT_MODES as readonly string[]).includes(rawSort)
          ? (rawSort as HtmlCommunitySortMode)
          : 'for_you';
      const rawCategory = c.req.query('category');
      const category: HtmlCommunityCategory | 'all' =
        rawCategory && (HTML_COMMUNITY_CATEGORIES as readonly string[]).includes(rawCategory)
          ? (rawCategory as HtmlCommunityCategory)
          : 'all';
      const excludeRaw = c.req.query('exclude');
      const excludeIds = excludeRaw ? excludeRaw.split(',').map((s) => s.trim()).filter(Boolean) : undefined;
      const limit = Number.parseInt(c.req.query('limit') ?? '24', 10);
      const result = await deps.service.getFeed(viewer, {
        sort,
        category,
        topic: c.req.query('topic') || undefined,
        query: c.req.query('q') || undefined,
        limit: Number.isFinite(limit) ? limit : 24,
        cursor: c.req.query('cursor') || null,
        excludeIds,
        seed: c.req.query('seed') || undefined,
      });
      return c.json(result);
    } catch (err) {
      return handleRouteError(c, err);
    }
  });

  app.get('/items/:id', optionalAuth, async (c) => {
    try {
      const viewer = await resolveViewer(c);
      const data = await deps.service.getItem(viewer, c.req.param('id'));
      c.header(
        'X-Html-Sandbox-Csp',
        buildHtmlCommunitySandboxCsp({
          itemId: data.item.id,
          playOrigin: deps.playOrigin,
          frameAncestors: deps.frameAncestors,
          isolatedPreview: Boolean(deps.isolatedPreview),
        }),
      );
      return c.json(data);
    } catch (err) {
      return handleRouteError(c, err);
    }
  });

  app.post('/items/:id/interact', bodyLimit({ maxSize: 16 * 1024 }), optionalAuth, async (c) => {
    if (!(await checkWriteLimit(c, 'html-community-interact', 60))) {
      return c.json({ error: { code: 'RATE_LIMITED', message: 'Too many requests' } }, 429);
    }
    const parsed = interactBodySchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: { code: 'INVALID_ARGUMENT', message: 'Invalid interaction payload' } }, 400);
    const auth = c.get('auth');
    if (auth && (!hasScope(auth, 'projects:write') || !hasMinRole(auth, 'editor') || !isWorkspaceWritable(auth))) {
      return c.json({ error: { code: 'FORBIDDEN', message: 'Write access is required for authenticated interactions' } }, 403);
    }
    try {
      const viewer = await resolveViewer(c);
      const result = await deps.service.interact(viewer, c.req.param('id'), parsed.data);
      return c.json(result);
    } catch (err) {
      return handleRouteError(c, err);
    }
  });

  app.post('/items/:id/comments', bodyLimit({ maxSize: 32 * 1024 }), deps.authenticate, requireWriteAccess, async (c) => {
    if (!(await checkWriteLimit(c, 'html-community-comment', 20))) {
      return c.json({ error: { code: 'RATE_LIMITED', message: 'Too many requests' } }, 429);
    }
    const parsed = commentBodySchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: { code: 'INVALID_ARGUMENT', message: 'Invalid comment payload' } }, 400);
    try {
      const viewer = await resolveViewer(c);
      const result = await deps.service.addComment(viewer, c.req.param('id'), parsed.data);
      return c.json(result, 201);
    } catch (err) {
      return handleRouteError(c, err);
    }
  });

  app.post('/submissions', bodyLimit({ maxSize: 64 * 1024 }), deps.authenticate, requireWriteAccess, async (c) => {
    if (!(await checkWriteLimit(c, 'html-community-submit', 15))) {
      return c.json({ error: { code: 'RATE_LIMITED', message: 'Too many requests' } }, 429);
    }
    const parsed = submissionBodySchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: { code: 'INVALID_ARGUMENT', message: 'Invalid submission payload' } }, 400);
    try {
      const viewer = await resolveViewer(c);
      const result = await deps.service.createSubmission(viewer, parsed.data);
      return c.json(result, 201);
    } catch (err) {
      return handleRouteError(c, err);
    }
  });

  app.post('/submissions/:id/withdraw', deps.authenticate, requireWriteAccess, async (c) => {
    try {
      const viewer = await resolveViewer(c);
      const result = await deps.service.withdrawSubmission(viewer, c.req.param('id'));
      return c.json(result);
    } catch (err) {
      return handleRouteError(c, err);
    }
  });

  app.delete('/submissions/:id', deps.authenticate, requireWriteAccess, async (c) => {
    try {
      const viewer = await resolveViewer(c);
      const result = await deps.service.deleteSubmission(viewer, c.req.param('id'));
      return c.json(result);
    } catch (err) {
      return handleRouteError(c, err);
    }
  });

  app.post('/submissions/:id/moderate', bodyLimit({ maxSize: 16 * 1024 }), deps.authenticate, requireWriteAccess, async (c) => {
    const parsed = moderateBodySchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: { code: 'INVALID_ARGUMENT', message: 'Invalid moderation payload' } }, 400);
    try {
      const viewer = await resolveViewer(c);
      const result = await deps.service.moderateSubmission(
        viewer.userId ?? 'moderator',
        c.req.param('id'),
        parsed.data.decision,
        parsed.data.reason ?? null,
        c.req.header('x-html-community-admin-token'),
      );
      return c.json(result);
    } catch (err) {
      return handleRouteError(c, err);
    }
  });

  app.get('/profile', optionalAuth, async (c) => {
    try {
      const viewer = await resolveViewer(c);
      return c.json(await deps.service.getProfile(viewer));
    } catch (err) {
      return handleRouteError(c, err);
    }
  });

  app.put('/profile', bodyLimit({ maxSize: 32 * 1024 }), deps.authenticate, requireWriteAccess, async (c) => {
    const parsed = profilePatchSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: { code: 'INVALID_ARGUMENT', message: 'Invalid profile payload' } }, 400);
    try {
      const viewer = await resolveViewer(c);
      return c.json(await deps.service.updateProfile(viewer, parsed.data));
    } catch (err) {
      return handleRouteError(c, err);
    }
  });

  app.post('/profile/media', bodyLimit({ maxSize: 6_500_000 }), deps.authenticate, requireWriteAccess, async (c) => {
    if (!(await checkWriteLimit(c, 'html-community-profile-media', 10))) {
      return c.json({ error: { code: 'RATE_LIMITED', message: 'Too many requests' } }, 429);
    }
    const parsed = profileMediaSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: { code: 'INVALID_ARGUMENT', message: 'Invalid profile media payload' } }, 400);
    try {
      const viewer = await resolveViewer(c);
      return c.json(await deps.service.uploadProfileMedia(viewer, parsed.data));
    } catch (err) {
      return handleRouteError(c, err);
    }
  });

  app.put('/follows', bodyLimit({ maxSize: 16 * 1024 }), deps.authenticate, requireWriteAccess, async (c) => {
    const parsed = followsPatchSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: { code: 'INVALID_ARGUMENT', message: 'Invalid follows payload' } }, 400);
    try {
      const viewer = await resolveViewer(c);
      return c.json(await deps.service.updateFollows(viewer, parsed.data));
    } catch (err) {
      return handleRouteError(c, err);
    }
  });

  app.get('/workspace-projects', optionalAuth, async (c) => {
    return c.json({ projects: [] });
  });

  app.post('/upload-deploy', deps.authenticate, requireWriteAccess, async (c) => {
    return c.json(
      {
        error: {
          code: 'CLOUD_DIRECT_UPLOAD_PENDING',
          message:
            'Direct HTML/ZIP bundle upload in Cloud Web is not enabled yet. Publish your Design, Game, or Motion project via Share and click "Submit to HTML Community".',
        },
      },
      501,
    );
  });

  return app;
}
