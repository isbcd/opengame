import assert from 'node:assert/strict';
import test from 'node:test';
import {
  renderRoutePreloadHints,
  resolvePreloadLocale,
  routePreloadKeyForPath,
  type RoutePreloadManifest,
} from '../../src/entrypoints/route-preloads.ts';

test('the root preloads Create unless an explicit destination takes precedence', () => {
  assert.equal(routePreloadKeyForPath('/'), 'agent');
  assert.equal(routePreloadKeyForPath('/agent'), 'agent');
  assert.equal(routePreloadKeyForPath('/', new URLSearchParams('utm_source=campaign')), 'agent');
  assert.equal(routePreloadKeyForPath('/', new URLSearchParams('page=explore')), 'explore');
  for (const search of ['project=p1', 'session=s1', 'templates=1', 'hostChrome=1']) {
    assert.equal(routePreloadKeyForPath('/', new URLSearchParams(search)), null);
  }
});

test('routePreloadKeyForPath covers canonical and alias Explore, Design, and Game Studio routes', () => {
  assert.equal(routePreloadKeyForPath('/explore'), 'explore');
  assert.equal(routePreloadKeyForPath('/explore/'), 'explore');

  // Canonical Design Studio routes and scene subpaths
  assert.equal(routePreloadKeyForPath('/design'), 'design');
  assert.equal(routePreloadKeyForPath('/design/'), 'design');
  assert.equal(routePreloadKeyForPath('/design/prototype'), 'design');
  assert.equal(routePreloadKeyForPath('/design/mobile-app/'), 'design');
  // Legacy alias
  assert.equal(routePreloadKeyForPath('/studios/design'), 'design');
  assert.equal(routePreloadKeyForPath('/studios/design/deck'), 'design');
  // Project editor routes must not preload the scene gallery chunk
  assert.equal(routePreloadKeyForPath('/design/projects'), null);
  assert.equal(routePreloadKeyForPath('/design/projects/abc-123'), null);

  // Game Studio routes (canonical + legacy alias, excluding project editor)
  assert.equal(routePreloadKeyForPath('/game'), 'game');
  assert.equal(routePreloadKeyForPath('/game/'), 'game');
  assert.equal(routePreloadKeyForPath('/game/templates'), 'game');
  assert.equal(routePreloadKeyForPath('/game/projects'), null);
  assert.equal(routePreloadKeyForPath('/game/projects/game-123'), null);
  assert.equal(routePreloadKeyForPath('/studios/game'), 'game');
  assert.equal(routePreloadKeyForPath('/studios/game/templates'), 'game');

  // Unrelated routes
  assert.equal(routePreloadKeyForPath('/settings/account'), null);
  assert.equal(routePreloadKeyForPath('/editor'), null);
});

test('resolvePreloadLocale picks the highest-priority supported non-English locale and skips English', () => {
  assert.equal(resolvePreloadLocale(null), null);
  assert.equal(resolvePreloadLocale('en-US,en;q=0.9,zh-CN;q=0.8'), null);
  assert.equal(resolvePreloadLocale('zh-CN,zh;q=0.9,en;q=0.8'), 'zh-CN');
  assert.equal(resolvePreloadLocale('zh_TW;q=0.8,ja-JP;q=0.9'), 'ja');
  assert.equal(resolvePreloadLocale('pt-PT,en;q=0.5'), 'pt-BR');
  assert.equal(resolvePreloadLocale('zh-CN;q=0,ko;q=0.7'), 'ko');
  assert.equal(resolvePreloadLocale('xx-YY,zz;q=0.5'), null);
});

test('renderRoutePreloadHints emits locale namespace modulepreloads for non-English Accept-Language', () => {
  const manifest: RoutePreloadManifest = {
    agent: {
      modules: ['/editor-assets/SuperAgentWorkspace-abc123.js'],
    },
    locales: {
      'zh-CN': {
        core: '/editor-assets/locale-zh-CN-core-aaa111.js',
        'super-agent': '/editor-assets/locale-zh-CN-super-agent-bbb222.js',
        game: '/editor-assets/locale-zh-CN-game-ccc333.js',
        settings: '/editor-assets/locale-zh-CN-settings-ddd444.js',
        design: '/editor-assets/locale-zh-CN-design-eee555.js',
      },
    },
  };

  const zhAgentHtml = renderRoutePreloadHints(manifest, 'agent', '', {
    acceptLanguage: 'zh-CN,zh;q=0.9,en;q=0.8',
  });
  assert.match(zhAgentHtml, /href="\/editor-assets\/SuperAgentWorkspace-abc123\.js"/);
  assert.match(zhAgentHtml, /href="\/editor-assets\/locale-zh-CN-core-aaa111\.js"/);
  assert.match(zhAgentHtml, /href="\/editor-assets\/locale-zh-CN-super-agent-bbb222\.js"/);
  assert.match(zhAgentHtml, /href="\/editor-assets\/locale-zh-CN-game-ccc333\.js"/);
  assert.match(zhAgentHtml, /href="\/editor-assets\/locale-zh-CN-settings-ddd444\.js"/);
  assert.doesNotMatch(zhAgentHtml, /locale-zh-CN-design-eee555\.js/);

  // Non-route pages still preload `core` locale chunk so React mount is not blocked.
  const zhEditorHtml = renderRoutePreloadHints(manifest, null, '', {
    acceptLanguage: 'zh-CN,zh;q=0.9',
  });
  assert.match(zhEditorHtml, /href="\/editor-assets\/locale-zh-CN-core-aaa111\.js"/);
  assert.doesNotMatch(zhEditorHtml, /locale-zh-CN-super-agent/);

  // English requests emit zero locale chunk preloads.
  const enAgentHtml = renderRoutePreloadHints(manifest, 'agent', '', {
    acceptLanguage: 'en-US,en;q=0.9,zh-CN;q=0.5',
  });
  assert.doesNotMatch(enAgentHtml, /locale-zh-CN/);
});

test('renderRoutePreloadHints emits image, module, and style preloads while deduplicating existing HTML links', () => {
  const manifest: RoutePreloadManifest = {
    design: {
      images: ['/editor-assets/studio-glass-sculpture-D8YlUmGd.avif'],
      modules: ['/editor-assets/DesignScenePage-BAOM39Es.js', '/editor-assets/HomeTopNav-B6XBGywO.js'],
      styles: ['/editor-assets/DesignScenePage-abc123.css'],
    },
  };
  const existingHtml = '<link rel="modulepreload" crossorigin href="/editor-assets/HomeTopNav-B6XBGywO.js" />';
  const html = renderRoutePreloadHints(manifest, routePreloadKeyForPath('/design/prototype'), existingHtml);

  assert.match(html, /<link rel="preload" as="image" href="\/editor-assets\/studio-glass-sculpture-D8YlUmGd\.avif" fetchpriority="high">/);
  assert.match(html, /<link rel="modulepreload" crossorigin href="\/editor-assets\/DesignScenePage-BAOM39Es\.js">/);
  assert.match(html, /<link rel="preload" as="style" crossorigin href="\/editor-assets\/DesignScenePage-abc123\.css">/);
  assert.doesNotMatch(html, /HomeTopNav-B6XBGywO\.js/);
  assert.equal(renderRoutePreloadHints(manifest, routePreloadKeyForPath('/design/projects/p1'), existingHtml), '');
});
