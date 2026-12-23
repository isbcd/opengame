// @vitest-environment happy-dom
import { afterEach, expect, it } from 'vitest';
import { resetPublicBaseCache } from '../../../shared/public-base';
import { publicUrl } from '../utils/publicBase';
import './createAppRouter';

afterEach(() => {
  document.head.querySelectorAll('meta[name="od-public-base"]').forEach(node => node.remove());
  resetPublicBaseCache();
});

it('the router limits the merged-site page prefix to Studio routes', () => {
  document.head.insertAdjacentHTML('beforeend', `<meta name="od-public-base" content="/studio" data-origin="${location.origin}"`
    + ' data-api="/studio/_api/site" data-auth="/studio/_api/game" data-assets="/studio-assets/game/b1">');
  resetPublicBaseCache();
  expect(publicUrl('/explore')).toBe('/studio/explore');
  expect(publicUrl('/editor/p1')).toBe('/studio/editor/p1');
  expect(publicUrl('/terms')).toBe('/terms');
  expect(publicUrl('/about/')).toBe('/about/');
});
