// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, it } from 'vitest';
import { resetPublicBaseCache } from '../../../shared/public-base';
import { StudioProductPicker } from './StudioProductPicker';

let root: Root | null = null;

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.replaceChildren();
  document.head.querySelectorAll('meta[name="od-public-base"]').forEach(node => node.remove());
  resetPublicBaseCache();
});

async function openProducts() {
  const host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  await act(async () => { root!.render(<StudioProductPicker selected={null} onSelect={() => {}} toast={{ showToast: () => {} }} />); });
  const trigger = host.querySelector<HTMLElement>('button');
  await act(async () => { trigger?.click(); });
  return document.querySelector('.om-studio-product-grid');
}

it('does not show the merged-site note on the original host', async () => {
  resetPublicBaseCache();
  const grid = await openProducts();
  expect(grid).not.toBeNull();
  expect(document.querySelector('[data-product-site-note]')).toBeNull();
});

it('explains on the merged host that products saved on the original host stay in that browser', async () => {
  document.head.insertAdjacentHTML('beforeend', `<meta name="od-public-base" content="/studio" data-origin="${location.origin}"`
    + ' data-api="/studio/_api/site" data-auth="/studio/_api/game" data-assets="/studio-assets/game/b1">');
  resetPublicBaseCache();
  await openProducts();
  expect(document.querySelector('[data-product-site-note]')?.textContent).toContain('previous site');
});
