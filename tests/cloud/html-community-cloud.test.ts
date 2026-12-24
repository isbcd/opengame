import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { MiddlewareHandler } from 'hono';
import {
  extractHtmlCommunityItemParam,
  injectHtmlCommunitySeo,
  isHtmlCommunitySeoPath,
  renderHtmlCommunityRobotsTxt,
  renderHtmlCommunitySitemapXml,
} from '../../gateway/html-community-seo.ts';
import type {
  HtmlCommunityComment,
  HtmlCommunityItem,
  HtmlCommunityStats,
  HtmlUserProfile,
} from '../../shared/html-community.ts';
import {
  HTML_COMMUNITY_LOCALES,
  localizedHtmlCommunityPath,
  localizedHtmlCommunitySeoLinks,
  parseLocalizedHtmlCommunityPath,
} from '../../shared/localized-html-community.ts';
import { isSpaRoutePath, isStandaloneSpaPath, spaPathnameToSearch } from '../../shared/spa-routes.ts';
import type { AuthEnv } from '../../src/auth/middleware.ts';
import { createHtmlCommunityRoutes } from '../../src/routes/html-community.ts';
import {
  HtmlCommunityCloudService,
  type HtmlCommunityCloudStore,
} from '../../src/services/html-community-cloud.ts';
import {
  createPrismHtmlCommunityCatalogLoader,
  HTML_COMMUNITY_PRISM_RESOURCE_ID,
  parsePrismHtmlCommunityPublication,
} from '../../src/services/prism-html-community.ts';

function makeSeedItem(id: string, title: string): HtmlCommunityItem {
  const now = Date.now();
  return {
    id,
    slug: id,
    title,
    description: `Demo ${title}`,
    category: 'games',
    tags: ['html5', 'canvas'],
    sourceKind: 'open-source',
    deploymentMode: 'cloud',
    shareUrl: `https://example.open-design.app/${id}`,
    previewUrl: `https://example.open-design.app/${id}`,
    coverUrl: 'https://opengraph.githubassets.com/1/example/repo',
    sourceRepoUrl: 'https://github.com/example/repo',
    sourceLicense: 'MIT',
    authorId: 'oss-author',
    authorName: 'Open Source Dev',
    visibility: 'public',
    moderationStatus: 'featured',
    allowRemix: true,
    qualityScore: 92,
    createdAt: now,
    updatedAt: now,
    publishedAt: now,
    stats: { views: 10, plays: 5, likes: 3, remixes: 1, comments: 0, shares: 0, reactions: {} },
    i18n: {
      'zh-CN': { title: `${title} 中文版`, description: `${title} 的中文介绍` },
    },
  };
}

function createMemoryStore(): HtmlCommunityCloudStore & {
  moderationLogs: Array<{ itemId: string; decision: string; reason: string | null; actorId: string }>;
} {
  const submissions = new Map<string, HtmlCommunityItem>();
  const stats = new Map<string, HtmlCommunityStats>();
  const comments = new Map<string, HtmlCommunityComment[]>();
  const profiles = new Map<string, HtmlUserProfile>();
  const userLocks = new Map<string, Promise<unknown>>();
  const moderationLogs: Array<{ itemId: string; decision: string; reason: string | null; actorId: string }> = [];

  const store: HtmlCommunityCloudStore & {
    moderationLogs: Array<{ itemId: string; decision: string; reason: string | null; actorId: string }>;
  } = {
    moderationLogs,
    async listPublicSubmissions(limit = 500) {
      return [...submissions.values()]
        .filter((s) => s.visibility === 'public' && (s.moderationStatus === 'approved' || s.moderationStatus === 'featured'))
        .sort((a, b) => b.publishedAt - a.publishedAt)
        .slice(0, limit);
    },
    async listAuthorSubmissions(authorId, limit = 200) {
      return [...submissions.values()]
        .filter((s) => s.authorId === authorId)
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .slice(0, limit);
    },
    async countPendingModeration() {
      return [...submissions.values()].filter((s) => s.visibility === 'public' && s.moderationStatus === 'pending').length;
    },
    async getSubmission(idOrSlug) {
      for (const item of submissions.values()) {
        if (item.id === idOrSlug || item.slug === idOrSlug) return item;
      }
      return null;
    },
    async upsertSubmission(item) {
      submissions.set(item.id, item);
      return item;
    },
    async deleteSubmission(id) {
      return submissions.delete(id);
    },
    async getStatsByIds(itemIds) {
      const out = new Map<string, HtmlCommunityStats>();
      for (const id of itemIds) {
        const s = stats.get(id);
        if (s) out.set(id, s);
      }
      return out;
    },
    async getStats(itemId) {
      return stats.get(itemId) ?? null;
    },
    async incrementStats(itemId, delta) {
      const cur = stats.get(itemId) ?? {
        views: 0,
        plays: 0,
        likes: 0,
        remixes: 0,
        comments: 0,
        shares: 0,
        reactions: {},
      };
      const reactions = { ...cur.reactions };
      if (delta.reactionDelta) {
        reactions[delta.reactionDelta.id] = Math.max(
          0,
          (reactions[delta.reactionDelta.id] ?? 0) + delta.reactionDelta.delta,
        );
      }
      const next: HtmlCommunityStats = {
        views: Math.max(0, cur.views + (delta.views ?? 0)),
        plays: Math.max(0, cur.plays + (delta.plays ?? 0)),
        likes: Math.max(0, cur.likes + (delta.likes ?? 0)),
        remixes: Math.max(0, cur.remixes + (delta.remixes ?? 0)),
        comments: Math.max(0, cur.comments + (delta.comments ?? 0)),
        shares: Math.max(0, cur.shares + (delta.shares ?? 0)),
        reactions,
      };
      stats.set(itemId, next);
      return next;
    },
    async listComments(itemId) {
      return [...(comments.get(itemId) ?? [])];
    },
    async insertComment(comment) {
      const list = comments.get(comment.itemId) ?? [];
      list.push(comment);
      comments.set(comment.itemId, list);
      return comment;
    },
    async getProfile(userId) {
      const p = profiles.get(userId);
      return p ? structuredClone(p) : null;
    },
    async saveProfile(profile) {
      const clone = structuredClone(profile);
      profiles.set(profile.viewerId, clone);
      return clone;
    },
    async withUserLock<T>(userId: string, fn: (scopedStore: HtmlCommunityCloudStore) => Promise<T>): Promise<T> {
      const prior = userLocks.get(userId) ?? Promise.resolve();
      const next = prior.catch(() => {}).then(() => fn(store));
      userLocks.set(userId, next);
      try {
        return await next;
      } finally {
        if (userLocks.get(userId) === next) userLocks.delete(userId);
      }
    },
    async appendModerationLog(entry) {
      moderationLogs.push(entry);
    },
  };
  return store;
}

function makeTestApp(adminToken = 'test-secret-token') {
  const store = createMemoryStore();
  const seed = [makeSeedItem('hextris', 'Hextris'), makeSeedItem('2048', '2048')];
  const service = new HtmlCommunityCloudService({
    store,
    loadCatalog: async () => seed,
    adminToken,
  });

  const authenticate: MiddlewareHandler<AuthEnv> = async (c, next) => {
    const authHeader = c.req.header('authorization');
    if (!authHeader?.startsWith('Bearer ')) {
      return c.json({ error: { code: 'UNAUTHORIZED', message: 'Missing token' } }, 401);
    }
    const rawToken = authHeader.slice('Bearer '.length).trim();
    const isReadOnly = rawToken.endsWith(':readonly');
    const userId = isReadOnly ? rawToken.slice(0, -':readonly'.length) : rawToken;
    c.set('auth', {
      userId,
      appUserId: userId,
      email: `${userId}@example.com`,
      displayName: `User ${userId}`,
      workspaceId: 'ws-1',
      workspaceRole: isReadOnly ? 'viewer' : 'owner',
      role: isReadOnly ? 'viewer' : 'owner',
      scopes: isReadOnly ? ['projects:read'] : ['projects:read', 'projects:write'],
      authMode: 'session',
      authMethod: 'session',
      effectiveWriteAccess: isReadOnly ? 'read_only' : 'writable',
    } as unknown as AuthEnv['Variables']['auth']);
    return next();
  };

  const app = createHtmlCommunityRoutes({
    service,
    authenticate,
    authStore: {
      async findUserById(userId) {
        return {
          id: userId,
          appUserId: userId,
          email: `${userId}@example.com`,
          displayName: `User ${userId}`,
          planTier: 'free',
        } as never;
      },
    },
    limiter: { async allow() { return true; } },
    trustProxyHops: 0,
    playOrigin: 'https://preview.open-design.app',
    frameAncestors: "'self' https://open-design.ai",
    isolatedPreview: true,
  });

  return { app, store, service };
}

describe('HTML Community cloud API & persistence', () => {
  it('serves feed, persists real interaction counters, serializes concurrent likes, and emits sandbox CSP', async () => {
    const { app } = makeTestApp();

    const feedRes = await app.request('/feed?sort=trending');
    assert.equal(feedRes.status, 200);
    const feed = await feedRes.json() as { items: HtmlCommunityItem[]; total: number };
    assert.equal(feed.total, 2);

    // Fire two simultaneous like requests from the same user — per-user lock must prevent double-counting.
    const [like1, like2] = await Promise.all([
      app.request('/items/hextris/interact', {
        method: 'POST',
        headers: { Authorization: 'Bearer alice', 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'like', on: true }),
      }),
      app.request('/items/hextris/interact', {
        method: 'POST',
        headers: { Authorization: 'Bearer alice', 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'like', on: true }),
      }),
    ]);
    assert.equal(like1.status, 200);
    assert.equal(like2.status, 200);

    const itemRes = await app.request('/items/hextris', {
      headers: { Authorization: 'Bearer alice' },
    });
    assert.equal(itemRes.status, 200);
    const csp = itemRes.headers.get('x-html-sandbox-csp') ?? '';
    assert.match(csp, /^sandbox allow-scripts\b/);
    const itemPayload = await itemRes.json() as { item: HtmlCommunityItem; viewer: { liked: boolean } };
    assert.equal(itemPayload.item.stats.likes, 4); // 3 seed + 1 (not 2!)
    assert.equal(itemPayload.viewer.liked, true);
  });

  it('enforces write scopes, supports sub- resubmission without shareUrl, anchored comments, and moderation', async () => {
    const { app, store } = makeTestApp('mod-token-123');

    // Read-only token must be rejected with 403 on write routes.
    const readOnlySub = await app.request('/submissions', {
      method: 'POST',
      headers: { Authorization: 'Bearer alice:readonly', 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Test', shareUrl: 'https://demo.open-design.app/a' }),
    });
    assert.equal(readOnlySub.status, 403);

    const createRes = await app.request('/submissions', {
      method: 'POST',
      headers: { Authorization: 'Bearer alice', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: 'Interactive Solar System',
        description: 'Orbit simulation in HTML5 Canvas',
        category: 'motion-3d',
        tags: ['canvas', '3d'],
        shareUrl: 'https://demo.open-design.app/solar',
      }),
    });
    assert.equal(createRes.status, 201);
    const { submission } = await createRes.json() as { submission: HtmlCommunityItem };
    assert.ok(submission.id.startsWith('sub-'), `Expected sub- prefix, got ${submission.id}`);
    assert.equal(submission.moderationStatus, 'pending');

    // Withdraw and resubmit by submissionId without passing shareUrl (ProfilePage flow).
    const withdrawRes = await app.request(`/submissions/${submission.id}/withdraw`, {
      method: 'POST',
      headers: { Authorization: 'Bearer alice' },
    });
    assert.equal(withdrawRes.status, 200);

    const resubmitRes = await app.request('/submissions', {
      method: 'POST',
      headers: { Authorization: 'Bearer alice', 'Content-Type': 'application/json' },
      body: JSON.stringify({ submissionId: submission.id, title: 'Interactive Solar System v2' }),
    });
    assert.equal(resubmitRes.status, 201);
    const { submission: resubmitted } = await resubmitRes.json() as { submission: HtmlCommunityItem };
    assert.equal(resubmitted.id, submission.id);
    assert.equal(resubmitted.shareUrl, 'https://demo.open-design.app/solar');
    assert.equal(resubmitted.moderationStatus, 'pending');

    // Non-owner cannot withdraw.
    const otherWithdraw = await app.request(`/submissions/${submission.id}/withdraw`, {
      method: 'POST',
      headers: { Authorization: 'Bearer bob' },
    });
    assert.equal(otherWithdraw.status, 403);

    // Non-owner cannot view or comment on a pending submission before moderation approval.
    const bobPendingComment = await app.request(`/items/${submission.id}/comments`, {
      method: 'POST',
      headers: { Authorization: 'Bearer bob', 'Content-Type': 'application/json' },
      body: JSON.stringify({ body: 'Too early!' }),
    });
    assert.equal(bobPendingComment.status, 404);

    // Moderation requires valid admin token.
    const badMod = await app.request(`/submissions/${submission.id}/moderate`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer admin',
        'Content-Type': 'application/json',
        'x-html-community-admin-token': 'wrong',
      },
      body: JSON.stringify({ decision: 'approved' }),
    });
    assert.equal(badMod.status, 403);

    const okMod = await app.request(`/submissions/${submission.id}/moderate`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer admin',
        'Content-Type': 'application/json',
        'x-html-community-admin-token': 'mod-token-123',
      },
      body: JSON.stringify({ decision: 'featured', reason: 'High quality interactive demo' }),
    });
    assert.equal(okMod.status, 200);
    assert.equal(store.moderationLogs.length, 1);

    // After approval/featuring, Bob can post an anchored pin comment and dwell increments plays.
    const commentRes = await app.request(`/items/${submission.id}/comments`, {
      method: 'POST',
      headers: { Authorization: 'Bearer bob', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        body: 'Saturn rings look awesome here!',
        anchor: { x: 42.5, y: 63.25, label: 'Saturn' },
      }),
    });
    assert.equal(commentRes.status, 201);
    const commentPayload = await commentRes.json() as { comment: HtmlCommunityComment; comments: HtmlCommunityComment[] };
    assert.equal(commentPayload.comment.anchor?.x, 42.5);
    assert.equal(commentPayload.comment.anchor?.y, 63.25);

    const dwellRes = await app.request(`/items/${submission.id}/interact`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'dwell', dwellMs: 5000 }),
    });
    assert.equal(dwellRes.status, 200);
    const dwellPayload = await dwellRes.json() as { item: HtmlCommunityItem };
    assert.equal(dwellPayload.item.stats.plays, 1);

    // Repeat submission with same targetKind+targetId+slug is idempotent.
    const repeat1 = await app.request('/submissions', {
      method: 'POST',
      headers: { Authorization: 'Bearer alice', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        targetKind: 'design',
        targetId: 'proj-1',
        slug: 'landing',
        title: 'Landing v1',
        shareUrl: 'https://demo.open-design.app/landing',
      }),
    });
    const repeat2 = await app.request('/submissions', {
      method: 'POST',
      headers: { Authorization: 'Bearer alice', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        targetKind: 'design',
        targetId: 'proj-1',
        slug: 'landing',
        title: 'Landing v2',
        shareUrl: 'https://demo.open-design.app/landing',
      }),
    });
    assert.equal(repeat1.status, 201);
    assert.equal(repeat2.status, 201);
    const r1 = await repeat1.json() as { submission: HtmlCommunityItem };
    const r2 = await repeat2.json() as { submission: HtmlCommunityItem };
    assert.equal(r1.submission.id, r2.submission.id);

    // ProfilePage delete with ?unpublish=1 succeeds cleanly in cloud mode.
    const delRes = await app.request(`/submissions/${r1.submission.id}?unpublish=1`, {
      method: 'DELETE',
      headers: { Authorization: 'Bearer alice' },
    });
    assert.equal(delRes.status, 200);
    assert.equal(((await delRes.json()) as { deleted: boolean }).deleted, true);

    // Stale/expired session cookie on public GET /feed degrades to guest instead of 401.
    const staleCookieFeed = await app.request('/feed', {
      headers: { Cookie: 'om_session=expired-token-xyz' },
    });
    assert.equal(staleCookieFeed.status, 200);
  });

  it('blocks private item interactions, supports profile media upload, and returns 501 for direct ZIP upload', async () => {
    const { app } = makeTestApp();

    const anonLike = await app.request('/items/hextris/interact', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'like', on: true }),
    });
    assert.equal(anonLike.status, 401);

    const privRes = await app.request('/submissions', {
      method: 'POST',
      headers: { Authorization: 'Bearer alice', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: 'Secret Prototype',
        shareUrl: 'https://demo.open-design.app/secret',
        visibility: 'private',
      }),
    });
    assert.equal(privRes.status, 201);
    const { submission: priv } = await privRes.json() as { submission: HtmlCommunityItem };

    assert.equal((await app.request(`/items/${priv.id}`, { headers: { Authorization: 'Bearer bob' } })).status, 404);
    assert.equal(
      (await app.request(`/items/${priv.id}/interact`, {
        method: 'POST',
        headers: { Authorization: 'Bearer bob', 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'view' }),
      })).status,
      404,
    );
    assert.equal(
      (await app.request(`/items/${priv.id}/comments`, {
        method: 'POST',
        headers: { Authorization: 'Bearer bob', 'Content-Type': 'application/json' },
        body: JSON.stringify({ body: 'Rejected' }),
      })).status,
      404,
    );

    // Profile media upload (1x1 transparent PNG) works in cloud mode.
    const png1x1 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    const mediaRes = await app.request('/profile/media', {
      method: 'POST',
      headers: { Authorization: 'Bearer alice', 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'avatar', mime: 'image/png', dataBase64: png1x1 }),
    });
    assert.equal(mediaRes.status, 200);
    const mediaPayload = await mediaRes.json() as { url: string; profile: HtmlUserProfile };
    assert.match(mediaPayload.url, /^data:image\/png;base64,/);
    assert.equal(mediaPayload.profile.avatarUrl, mediaPayload.url);

    // Direct ZIP upload returns explicit 501 guidance.
    const uploadRes = await app.request('/upload-deploy', {
      method: 'POST',
      headers: { Authorization: 'Bearer alice', 'Content-Type': 'application/json' },
      body: JSON.stringify({ htmlContent: '<h1>hi</h1>' }),
    });
    assert.equal(uploadRes.status, 501);
  });
});

describe('HTML Community 11-locale SEO URLs, hreflang, and sitemap', () => {
  it('parses and routes all 11 locale paths in SPA routes', () => {
    assert.equal(HTML_COMMUNITY_LOCALES.length, 11);
    for (const locale of HTML_COMMUNITY_LOCALES) {
      const hubPath = localizedHtmlCommunityPath(locale);
      const itemPath = localizedHtmlCommunityPath(locale, 'hextris');
      assert.equal(isHtmlCommunitySeoPath(hubPath), true);
      assert.equal(isHtmlCommunitySeoPath(itemPath), true);
      assert.equal(isSpaRoutePath(hubPath), true);
      assert.equal(isStandaloneSpaPath(itemPath), true);
      assert.equal(parseLocalizedHtmlCommunityPath(hubPath)?.locale, locale);
      assert.equal(extractHtmlCommunityItemParam(itemPath), 'hextris');
      assert.equal(spaPathnameToSearch(itemPath), '?page=html&item=hextris');
    }
    assert.equal(parseLocalizedHtmlCommunityPath('/zh/html-explore')?.locale, 'zh-CN');
    assert.equal(parseLocalizedHtmlCommunityPath('/xx-YY/html-explore'), null);
  });

  it('injects localized metadata, real-translation-only hreflang, BreadcrumbList, SSR links, and non-prod noindex', () => {
    const shell = '<!doctype html><html lang="en"><head><!-- openmotion:metadata --><title>Old</title><!-- /openmotion:metadata --></head><body><div id="root"></div>\n    <script></script></body></html>';
    const item = makeSeedItem('hextris', 'Hextris');
    const related = [makeSeedItem('2048', '2048')];

    // Production origin + translated zh-CN item -> index, follow + self-canonical + BreadcrumbList + related link.
    const zhHtml = injectHtmlCommunitySeo(shell, '/zh-CN/html-explore/hextris', 'https://open-design.ai', item, {
      relatedItems: related,
    });
    assert.match(zhHtml, /<html lang="zh-CN"/);
    assert.match(zhHtml, /<meta name="robots" content="index, follow" \/>/);
    assert.match(zhHtml, /<title>Hextris 中文版 — OpenDesign HTML 社区<\/title>/);
    assert.match(zhHtml, /<link rel="canonical" href="https:\/\/open-design\.ai\/zh-CN\/html-explore\/hextris" \/>/);
    assert.match(zhHtml, /<link rel="alternate" hreflang="en" href="https:\/\/open-design\.ai\/html-explore\/hextris" \/>/);
    assert.match(zhHtml, /<link rel="alternate" hreflang="x-default" href="https:\/\/open-design\.ai\/html-explore\/hextris" \/>/);
    assert.doesNotMatch(zhHtml, /hreflang="ja"/); // No fake-i18n hreflang for untranslated locale!
    assert.match(zhHtml, /"@type":"BreadcrumbList"/);
    assert.match(zhHtml, /href="\/zh-CN\/html-explore\/2048"/);

    // Untranslated locale (/ja/html-explore/hextris) -> noindex + canonical back to English.
    const jaUntranslated = injectHtmlCommunitySeo(shell, '/ja/html-explore/hextris', 'https://open-design.ai', item);
    assert.match(jaUntranslated, /<meta name="robots" content="noindex, nofollow" \/>/);
    assert.match(jaUntranslated, /<link rel="canonical" href="https:\/\/open-design\.ai\/html-explore\/hextris" \/>/);

    // Preview/localhost origin -> always noindex, nofollow.
    const previewHtml = injectHtmlCommunitySeo(shell, '/html-explore', 'https://preview-1841.open-design.ai', null, {
      listItems: [item],
    });
    assert.match(previewHtml, /<meta name="robots" content="noindex, nofollow" \/>/);
    assert.match(previewHtml, /href="\/html-explore\/category\/games"/);
    assert.match(previewHtml, /href="\/html-explore\/hextris"/);

    // Not-found detail slug -> noindex, nofollow + no JSON-LD.
    const notFoundHtml = injectHtmlCommunitySeo(shell, '/html-explore/does-not-exist', 'https://open-design.ai', null, {
      notFound: true,
    });
    assert.match(notFoundHtml, /<meta name="robots" content="noindex, nofollow" \/>/);
    assert.doesNotMatch(notFoundHtml, /application\/ld\+json/);

    const links = localizedHtmlCommunitySeoLinks('/ja/html-explore', 'https://open-design.ai');
    assert.equal(links.length, 1 + 11 + 1);
  });

  it('generates multi-locale sitemap.xml without fake-i18n duplicates and uses /html-explore/sitemap.xml in robots.txt', () => {
    const items = [makeSeedItem('hextris', 'Hextris'), makeSeedItem('2048', '2048')];
    const xml = renderHtmlCommunitySitemapXml('https://open-design.ai', items);
    assert.match(xml, /xmlns:xhtml="http:\/\/www\.w3\.org\/1999\/xhtml"/);
    // 11 hubs + (6 categories * 11 locales) + (2 items * 2 real locales [en, zh-CN]) = 11 + 66 + 4 = 81
    const urlCount = (xml.match(/<url>/g) ?? []).length;
    assert.equal(urlCount, 11 + 6 * 11 + items.length * 2);
    assert.match(xml, /<loc>https:\/\/open-design\.ai\/ja\/html-explore\/category\/games<\/loc>/);
    assert.match(xml, /<loc>https:\/\/open-design\.ai\/zh-CN\/html-explore\/hextris<\/loc>/);
    assert.doesNotMatch(xml, /<loc>https:\/\/open-design\.ai\/ja\/html-explore\/hextris<\/loc>/);

    const robots = renderHtmlCommunityRobotsTxt('https://open-design.ai');
    assert.match(robots, /Allow: \/zh-CN\/html-explore/);
    assert.match(robots, /Allow: \/ja\/html-explore/);
    assert.match(robots, /Sitemap: https:\/\/open-design\.ai\/html-explore\/sitemap\.xml/);
  });

  it('parses Prism publication into 11-locale items and rejects cross-environment prod<-dev mismatch', async () => {
    const samplePub = {
      resourceId: HTML_COMMUNITY_PRISM_RESOURCE_ID,
      channel: 'default',
      environment: 'dev',
      publicationId: 'd4bf4fb6-b272-4ecd-81c8-eb81298f82df',
      versionId: 'ver_4f6a3c515ced47ac96b29f639fef9ecb',
      generation: 1,
      defaultLocale: 'en',
      content: {
        en: {
          hub: { seoTitle: 'Hub EN', seoDescription: 'Desc EN', heading: 'H1 EN', brandSuffix: 'OpenDesign HTML Community' },
          categories: [{ id: 'games', label: 'Games', seoTitle: 'Games', seoDescription: 'Games desc' }],
          items: [{
            id: 'oss-hextris',
            slug: 'hextris',
            title: 'Hextris',
            description: 'Fast-paced hexagonal puzzle game',
            category: 'games',
            tags: ['html5'],
            sourceKind: 'open-source',
            shareUrl: 'https://hextris.io/',
            previewUrl: 'https://hextris.io/',
            coverImageUrl: null,
            previewVideoUrl: null,
            sourceRepoUrl: 'https://github.com/Hextris/hextris',
            sourceLicense: 'GPL-3.0',
            authorId: 'oss-hextris',
            authorName: 'Hextris',
            allowRemix: true,
            moderationStatus: 'featured',
            qualityScore: 95,
          }],
        },
        zh: {
          hub: { seoTitle: 'Hub ZH', seoDescription: 'Desc ZH', heading: 'H1 ZH', brandSuffix: 'OpenDesign HTML 社区' },
          categories: [{ id: 'games', label: '游戏', seoTitle: '游戏', seoDescription: '游戏描述' }],
          items: [{
            id: 'oss-hextris',
            slug: 'hextris',
            title: '六边形俄罗斯方块 Hextris',
            description: '快节奏六边形 HTML5 益智小游戏',
            category: 'games',
            tags: ['html5'],
            sourceKind: 'open-source',
            shareUrl: 'https://hextris.io/',
            previewUrl: 'https://hextris.io/',
            coverImageUrl: null,
            previewVideoUrl: null,
            sourceRepoUrl: 'https://github.com/Hextris/hextris',
            sourceLicense: 'GPL-3.0',
            authorId: 'oss-hextris',
            authorName: 'Hextris',
            allowRemix: true,
            moderationStatus: 'featured',
            qualityScore: 95,
          }],
        },
      },
    };

    const parsed = parsePrismHtmlCommunityPublication(samplePub, 'dev');
    assert.equal(parsed.items.length, 1);
    assert.equal(parsed.items[0]?.i18n?.['zh-CN']?.title, '六边形俄罗斯方块 Hextris');
    assert.throws(() => parsePrismHtmlCommunityPublication(samplePub, 'prod'), /environment mismatch/i);

    let requestedUrl = '';
    let fetchCalls = 0;
    let statusToReturn = 200;
    const loader = createPrismHtmlCommunityCatalogLoader('dev', {
      cacheTtlMs: 5,
      failureBackoffMs: 20,
      fetchImpl: (async (input: string | URL | Request) => {
        requestedUrl = String(input);
        fetchCalls += 1;
        await new Promise((resolve) => setTimeout(resolve, 10));
        if (statusToReturn !== 200) {
          return new Response('upstream error', { status: statusToReturn });
        }
        return new Response(JSON.stringify(samplePub), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }) as typeof fetch,
    });
    // Concurrent cold-start calls must coalesce into a single upstream fetch.
    const [loaded1, loaded2] = await Promise.all([loader(), loader()]);
    assert.equal(fetchCalls, 1);
    assert.match(requestedUrl, /^https:\/\/r\.powerformer\.net\/resources\/be62e358-5715-4cd3-ae05-c1108f7a1ca7\/channels\/default\/main\.json$/);
    assert.equal(loaded1.length, 1);
    assert.equal(loaded2[0]?.i18n?.['zh-CN']?.description, '快节奏六边形 HTML5 益智小游戏');

    // After TTL expiry, an HTTP 503 must preserve last-known-good cached items (not fall back to seed).
    await new Promise((resolve) => setTimeout(resolve, 15));
    statusToReturn = 503;
    const stale = await loader();
    assert.equal(stale.length, 1);
    assert.equal(stale[0]?.id, 'oss-hextris');

    // Intentionally empty validated publication must be honored rather than resurrecting seeded items.
    const emptyLoader = createPrismHtmlCommunityCatalogLoader('dev', {
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({
            ...samplePub,
            content: {
              en: { ...samplePub.content.en, items: [] },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )) as typeof fetch,
    });
    const emptyItems = await emptyLoader();
    assert.equal(emptyItems.length, 0);
  });
});
