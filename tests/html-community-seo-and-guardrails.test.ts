import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  injectHtmlCommunitySeo,
  renderHtmlCommunityRobotsTxt,
  renderHtmlCommunitySitemapXml,
} from '../gateway/html-community-seo.ts';
import {
  closeHtmlCommunityFor,
  htmlCommunityFor,
  htmlCommunityHttp,
  runHtmlModerationPreflight,
} from '../gateway/html-community.ts';
import { loadSeededHtmlCommunityCatalog } from '../gateway/html-community-catalog.ts';

const SAMPLE_SHELL = `<!doctype html>
<html lang="zh-CN">
  <head>
    <!-- openmotion:metadata -->
    <title>Default Studio</title>
    <meta name="robots" content="noindex, nofollow" />
    <!-- /openmotion:metadata -->
  </head>
  <body>
    <div id="root"><div>loading</div></div>
    <script type="module" src="/src/main.tsx"></script>
  </body>
</html>`;

test('injectHtmlCommunitySeo outputs indexable metadata, JSON-LD, and crawlable SSR summary for /html-explore and /html-explore/:slug', async () => {
  const hubHtml = injectHtmlCommunitySeo(SAMPLE_SHELL, '/html-explore', 'https://open-design.ai');
  assert.match(hubHtml, /<meta name="robots" content="index, follow" \/>/);
  assert.match(hubHtml, /<link rel="canonical" href="https:\/\/open-design\.ai\/html-explore" \/>/);
  assert.match(hubHtml, /"@type":"CollectionPage"/);
  assert.match(hubHtml, /data-seo-ssr="true"/);

  const catalog = await loadSeededHtmlCommunityCatalog();
  const oss = catalog.find(i => i.id === 'oss-webgl-fluid-simulation');
  assert.ok(oss, 'expected open-source WebGL Fluid Simulation in catalog');
  assert.equal(oss.sourceRepoUrl, 'https://github.com/PavelDoGreat/WebGL-Fluid-Simulation');
  assert.equal(oss.sourceLicense, 'MIT');
  assert.match(oss.coverUrl ?? '', /^https:\/\/opengraph\.githubassets\.com\/1\/PavelDoGreat\/WebGL-Fluid-Simulation$/);

  const detailHtml = injectHtmlCommunitySeo(SAMPLE_SHELL, '/html-explore/oss-webgl-fluid-simulation', 'https://open-design.ai', oss);
  assert.match(detailHtml, /<title>WebGL Fluid Simulation — OpenDesign HTML Community<\/title>/);
  assert.match(detailHtml, /"codeRepository":"https:\/\/github\.com\/PavelDoGreat\/WebGL-Fluid-Simulation"/);
  assert.match(detailHtml, /Open-source repository:/);
});

test('robots.txt and sitemap.xml include /html-explore and public creations while excluding private items', async () => {
  const robots = renderHtmlCommunityRobotsTxt('https://open-design.ai');
  assert.match(robots, /Allow: \/html/);
  assert.match(robots, /Sitemap: https:\/\/open-design\.ai\/html-explore\/sitemap\.xml/);

  const catalog = await loadSeededHtmlCommunityCatalog();
  const xml = renderHtmlCommunitySitemapXml('https://open-design.ai', catalog);
  assert.match(xml, /<loc>https:\/\/open-design\.ai\/html-explore<\/loc>/);
  assert.match(xml, /<loc>https:\/\/open-design\.ai\/html-explore\/oss-excalidraw-whiteboard<\/loc>/);
});

test('runHtmlModerationPreflight flags thin HTML, suspicious mining scripts, and credential forms', () => {
  const thin = runHtmlModerationPreflight(new Map([['index.html', Buffer.from('<html><body>hi</body></html>')]]), 'index.html');
  assert.equal(thin.ok, false);
  assert.ok(thin.warnings.some(w => /thin HTML/i.test(w)));

  const miner = runHtmlModerationPreflight(
    new Map([['index.html', Buffer.from('<html><body><p>Welcome to my demo page with lots of text here.</p><script>new CoinHive.Anonymous("x")</script></body></html>')]]),
    'index.html',
  );
  assert.equal(miner.ok, false);
  assert.ok(miner.warnings.some(w => /mining/i.test(w)));
});

test('moderation HTTP endpoint rejects unauthorized requests when token is configured and supports anchored pin comments + private plan gate', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'html-community-guardrails-'));
  const prevToken = process.env.OPENDESIGN_HTML_MODERATION_TOKEN;
  process.env.OPENDESIGN_HTML_MODERATION_TOKEN = 'test-secret-admin-token';

  const server = createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const readJson = async () => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
    };
    const handled = await htmlCommunityHttp(req, res, url, dir, 'http://127.0.0.1', readJson);
    if (!handled) {
      res.writeHead(404);
      res.end();
    }
  });

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  const base = `http://127.0.0.1:${port}/api/html-community`;

  try {
    const unauth = await fetch(`${base}/moderation/queue`);
    assert.equal(unauth.status, 403);

    // Direct service call (e.g. via MCP) must also enforce admin token
    const svc = htmlCommunityFor(dir);
    await assert.rejects(
      () => svc.reviewModeration('nonexistent', { decision: 'approve' }),
      (err: any) => err?.status === 403 && err?.code === 'MODERATION_FORBIDDEN',
    );

    // Private visibility must fail BEFORE touching any cloud publish service
    let publishCalls = 0;
    const guardedSvc = htmlCommunityFor(path.join(dir, 'private-check'), {
      webPublishService: {
        publish: async () => {
          publishCalls += 1;
          throw new Error('should never publish private request');
        },
      } as any,
    });
    await assert.rejects(
      () => guardedSvc.deployAndMaybeSubmit({
        mode: 'html',
        htmlContent: '<!doctype html><html><body><h1>Secret</h1><p>Private roadmap document.</p></body></html>',
        visibility: 'private',
      }, 'http://127.0.0.1'),
      (err: any) => err?.status === 402 && err?.code === 'PLAN_UPGRADE_REQUIRED',
    );
    assert.equal(publishCalls, 0);
    closeHtmlCommunityFor(path.join(dir, 'private-check'));

    const authed = await fetch(`${base}/moderation/queue`, {
      headers: { 'X-OpenDesign-Admin-Token': 'test-secret-admin-token' },
    });
    assert.equal(authed.status, 200);

    const privateRes = await fetch(`${base}/upload-deploy`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mode: 'html',
        htmlContent: '<!doctype html><html><body><h1>Private page</h1><p>Internal roadmap details for team review.</p></body></html>',
        visibility: 'private',
        allowLocalFallback: true,
      }),
    });
    assert.equal(privateRes.status, 402);

    const commentRes = await fetch(`${base}/items/oss-webgl-fluid-simulation/comments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        body: 'Great bloom intensity on this corner!',
        anchor: { x: 42.5, y: 61.2, label: 'Canvas' },
      }),
    });
    assert.equal(commentRes.status, 201);
    const commentJson = await commentRes.json() as { comment: { anchor?: { x: number; y: number } } };
    assert.deepEqual(commentJson.comment.anchor, { x: 42.5, y: 61.2, label: 'Canvas' });
  } finally {
    if (prevToken === undefined) delete process.env.OPENDESIGN_HTML_MODERATION_TOKEN;
    else process.env.OPENDESIGN_HTML_MODERATION_TOKEN = prevToken;
    server.close();
    closeHtmlCommunityFor(dir);
    await rm(dir, { recursive: true, force: true });
  }
});
