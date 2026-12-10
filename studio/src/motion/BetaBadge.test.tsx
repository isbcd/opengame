// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { BetaBadge } from './BetaBadge';
import { discord } from './CommunityLink';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => { act(() => root.unmount()); container.remove(); });

it('renders an untranslated Beta link to the Discord feedback channel with an explanatory name', () => {
  act(() => root.render(<BetaBadge />));
  const link = container.querySelector('a')!;
  expect(link.textContent).toBe('Beta');
  expect(link.getAttribute('href')).toBe(discord.href);
  expect(link.target).toBe('_blank');
  expect(link.rel).toBe('noopener noreferrer');
  expect(link.dataset.size).toBe('xs');
  expect(link.getAttribute('aria-label')).toBe(
    'Beta. OpenDesign is in beta. Features and results may change. Share feedback on Discord.',
  );
  expect(container.querySelector('button')).toBeNull();
});
