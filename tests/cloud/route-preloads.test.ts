import assert from 'node:assert/strict';
import test from 'node:test';
import {
  renderRoutePreloadHints,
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

  // Game Studio routes
  assert.equal(routePreloadKeyForPath('/studios/game'), 'game');
  assert.equal(routePreloadKeyForPath('/studios/game/templates'), 'game');

  // Unrelated routes
  assert.equal(routePreloadKeyForPath('/settings/account'), null);
  assert.equal(routePreloadKeyForPath('/editor'), null);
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
