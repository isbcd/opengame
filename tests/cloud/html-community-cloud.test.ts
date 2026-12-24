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
  const moderationLogs: Array<{ itemId: string; decision: string; reason: string | null; actorId: string }> = [];

  return {
    moderationLogs,
    async listSubmissions() {
      return [...submissions.values()];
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
    async listAllStats() {
      return new Map(stats);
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
      return profiles.get(userId) ?? null;
    },
    async saveProfile(profile) {
      profiles.set(profile.viewerId, profile);
      return profile;
    },
    async appendModerationLog(entry) {
      moderationLogs.push(entry);
    },
  };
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
    const userId = authHeader.slice('Bearer '.length).trim();
    c.set('auth', {
      userId,
      appUserId: userId,
      email: `${userId}@example.com`,
      displayName: `User ${userId}`,
      workspaceId: 'ws-1',
      workspaceRole: 'owner',
      role: 'owner',
      scopes: ['*'],
      authMode: 'session',
      authMethod: 'session',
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
  it('serves feed, persists real interaction counters, and emits sandbox CSP header', async () => {
    const { app } = makeTestApp();

    const feedRes = await app.request('/feed?sort=trending');
    assert.equal(feedRes.status, 200);
    const feed = await feedRes.json() as { items: HtmlCommunityItem[]; total: number };
    assert.equal(feed.total, 2);

    const likeRes = await app.request('/items/hextris/interact', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer alice',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ action: 'like', on: true }),
    });
    assert.equal(likeRes.status, 200);
    const likePayload = await likeRes.json() as { item: HtmlCommunityItem };
    assert.equal(likePayload.item.stats.likes, 4);

    const itemRes = await app.request('/items/hextris', {
      headers: { Authorization: 'Bearer alice' },
    });
    assert.equal(itemRes.status, 200);
    const csp = itemRes.headers.get('x-html-sandbox-csp') ?? '';
    assert.match(csp, /^sandbox allow-scripts\b/);
    const itemPayload = await itemRes.json() as { item: HtmlCommunityItem; viewer: { liked: boolean } };
    assert.equal(itemPayload.item.stats.likes, 4);
    assert.equal(itemPayload.viewer.liked, true);
  });

  it('persists anchored visual pin comments and enforces owner/admin authorization', async () => {
    const { app, store } = makeTestApp('mod-token-123');

    const unauthSub = await app.request('/submissions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Test', shareUrl: 'https://demo.open-design.app/a' }),
    });
    assert.equal(unauthSub.status, 401);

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
    assert.equal(submission.moderationStatus, 'pending');

    // Non-owner cannot withdraw or delete.
    const otherWithdraw = await app.request(`/submissions/${submission.id}/withdraw`, {
      method: 'POST',
      headers: { Authorization: 'Bearer bob' },
    });
    assert.equal(otherWithdraw.status, 403);

    // Post anchored pin comment.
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
    assert.equal(commentPayload.comment.anchor?.label, 'Saturn');
    assert.equal(commentPayload.comments.length, 1);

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
    assert.equal(store.moderationLogs[0]?.decision, 'featured');
  });

  it('blocks interactions/comments on private submissions and requires auth for likes', async () => {
    const { app } = makeTestApp();

    // Anonymous like must fail with 401.
    const anonLike = await app.request('/items/hextris/interact', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'like', on: true }),
    });
    assert.equal(anonLike.status, 401);

    // Owner creates a private submission.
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

    // Non-owner cannot view, interact, or comment on private item.
    const bobGet = await app.request(`/items/${priv.id}`, { headers: { Authorization: 'Bearer bob' } });
    assert.equal(bobGet.status, 404);

    const bobInteract = await app.request(`/items/${priv.id}/interact`, {
      method: 'POST',
      headers: { Authorization: 'Bearer bob', 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'view' }),
    });
    assert.equal(bobInteract.status, 404);

    const bobComment = await app.request(`/items/${priv.id}/comments`, {
      method: 'POST',
      headers: { Authorization: 'Bearer bob', 'Content-Type': 'application/json' },
      body: JSON.stringify({ body: 'Should be rejected' }),
    });
    assert.equal(bobComment.status, 404);

    // Cloud upload-deploy returns explicit 501 guidance rather than 404.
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
    assert.equal(parseLocalizedHtmlCommunityPath('/zh/html')?.locale, 'zh-CN');
    assert.equal(parseLocalizedHtmlCommunityPath('/xx-YY/html'), null);
  });

  it('injects localized metadata, canonical, 11 hreflang alternates + x-default, and JSON-LD', () => {
    const shell = '<!doctype html><html lang="en"><head><!-- openmotion:metadata --><title>Old</title><!-- /openmotion:metadata --></head><body><div id="root"></div>\n    <script></script></body></html>';
    const item = makeSeedItem('hextris', 'Hextris');

    const zhHtml = injectHtmlCommunitySeo(shell, '/zh-CN/html/hextris', 'https://open-design.ai', item);
    assert.match(zhHtml, /<html lang="zh-CN"/);
    assert.match(zhHtml, /<title>Hextris 中文版 — OpenDesign HTML 社区<\/title>/);
    assert.match(zhHtml, /<link rel="canonical" href="https:\/\/open-design\.ai\/zh-CN\/html\/hextris" \/>/);
    assert.match(zhHtml, /<link rel="alternate" hreflang="en" href="https:\/\/open-design\.ai\/html\/hextris" \/>/);
    assert.match(zhHtml, /<link rel="alternate" hreflang="ja" href="https:\/\/open-design\.ai\/ja\/html\/hextris" \/>/);
    assert.match(zhHtml, /<link rel="alternate" hreflang="x-default" href="https:\/\/open-design\.ai\/html\/hextris" \/>/);
    assert.match(zhHtml, /"inLanguage":"zh-CN"/);

    const links = localizedHtmlCommunitySeoLinks('/ja/html', 'https://open-design.ai');
    assert.equal(links.length, 1 + 11 + 1); // 1 canonical + 11 locales + 1 x-default
  });

  it('generates multi-locale sitemap.xml with xhtml:link alternates and robots.txt', () => {
    const items = [makeSeedItem('hextris', 'Hextris'), makeSeedItem('2048', '2048')];
    const xml = renderHtmlCommunitySitemapXml('https://open-design.ai', items);
    assert.match(xml, /xmlns:xhtml="http:\/\/www\.w3\.org\/1999\/xhtml"/);
    const urlCount = (xml.match(/<url>/g) ?? []).length;
    assert.equal(urlCount, (1 + items.length) * 11);
    assert.match(xml, /<loc>https:\/\/open-design\.ai\/ja\/html\/hextris<\/loc>/);
    assert.match(xml, /<xhtml:link rel="alternate" hreflang="x-default" href="https:\/\/open-design\.ai\/html\/hextris" \/>/);

    const robots = renderHtmlCommunityRobotsTxt('https://open-design.ai');
    assert.match(robots, /Allow: \/zh-CN\/html/);
    assert.match(robots, /Allow: \/ja\/html/);
    assert.match(robots, /Sitemap: https:\/\/open-design\.ai\/sitemap\.xml/);
  });
});
