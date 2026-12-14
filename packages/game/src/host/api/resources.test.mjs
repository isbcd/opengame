import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { productApiPrefix } from '@opendesignai/contracts';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { build } from 'vite';
import { LEGACY_API_PREFIX } from '../../../../../shared/api-paths.ts';
import { resolveHost } from '../../../build/resolve-host.ts';

// Render the real cards and links. Isolate their unrelated editor actions and controls.
const standIns = new Map([
  ['open-design-ui/button', 'export const Button = ({children}) => children'],
  ['open-design-ui/icon-button', 'export const IconButton = () => null'],
  ['open-design-ui/slider', 'export const Slider = () => null'],
  ['@base-ui/react/dialog', 'export const Dialog = { Root: () => null }'],
  ['../components/ui/Popover', 'export const Popover = () => null'],
  ['../components/WebPublishPopover', 'export const WebPublishPopover = () => null'],
  ['../motion/game/gameSkins', 'export const resolveRemixOutputRevision = () => null'],
  ['../design/designClient', 'export const designClient = {}'],
  ['../i18n/I18n', 'export const useI18n = () => ({ t: key => key })'],
  ['../icons/RemixIcons', 'export const RemixIcon = () => null'],
  ['../motion/generationLabels', 'export const modelDisplayLabel = key => key'],
  ['./gamePublish/gamePublishEntry', `
    export const buildGamePublishOpenInput = () => null;
    export const resolveGameCloudTarget = () => null;
    export const resolvePublishableGameId = () => null;
  `],
  ['./gamePublish/gamePublishStore', 'export const gamePublishActions = {}, useGamePublishSession = () => null'],
  ['../utils/cloudRuntime', 'export const useCloudDisklessMode = () => true'],
  ['../utils/platformHost', 'export const getDesktopBridge = () => null'],
  ['../utils/workspaceLink', 'export const openWorkspaceLink = () => null, resolveWorkspaceLink = () => null'],
]);

test('mounted mixed cards omit foreign covers and retain gateway previews and download links', async t => {
  const root = resolve(import.meta.dirname, '../../..');
  const dir = mkdtempSync(resolve(root, '.game-resources-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const entry = resolve(dir, 'entry.ts');
  writeFileSync(entry, `
    export { bindGameHost } from '../src/host/binding';
    export { createGameApi } from '../src/host/api/index';
    export { ArtifactDeliverableCard } from '../../../studio/src/super-agent/ArtifactDeliverableCard';
    export { PreviewLink } from '../../../studio/src/super-agent/PreviewLink';
    export { resolveArtifactMediaUrl } from '../../../studio/src/super-agent/MediaPreviewLightbox';
  `);
  await build({
    configFile: false, root, logLevel: 'silent',
    plugins: [{
      name: 'fixture:card-controls', enforce: 'pre',
      resolveId(id) { if (standIns.has(id)) return '\0' + id; },
      load(id) { if (id.startsWith('\0')) return standIns.get(id.slice(1)); },
    }, await resolveHost()],
    build: {
      outDir: resolve(dir, 'dist'), lib: { entry, formats: ['es'], fileName: () => 'resources.mjs' },
      rolldownOptions: { external: ['react', 'react/jsx-runtime'] },
    },
  });
  const ui = await import(pathToFileURL(resolve(dir, 'dist/resources.mjs')));
  const { signal } = new AbortController();
  const origin = 'https://game.invalid';
  const api = ui.createGameApi({ sdk: {}, signal, origin, account: { subscribe: () => () => {} } });
  t.after(ui.bindGameHost({ api, signal, route: { current: () => new URL('/studios/game', origin) } }));
  const base = productApiPrefix('game');
  const card = (kind, path) => renderToStaticMarkup(createElement(ui.ArtifactDeliverableCard, {
    artifact: { kind, id: kind, title: kind, previewUrl: LEGACY_API_PREFIX + path },
  }));
  for (const [kind, path] of [['design-project', '/design/one/cover'], ['motion-project', '/projects/two/preview']]) {
    const html = card(kind, path);
    assert.ok(html.includes('data-kind="' + kind + '"'));
    assert.doesNotMatch(html, /<img|motion-api/);
  }
  const asset = '/assets/art/versions/v1/file';
  assert.ok(card('asset-image', asset).includes('src="' + base + asset + '"'));
  for (const kind of ['asset-image', 'asset-audio', 'asset-video']) {
    assert.equal(ui.resolveArtifactMediaUrl({ kind, assetId: 'art', versionId: 'v1' }), base + asset);
  }
  const link = path => renderToStaticMarkup(createElement(ui.PreviewLink, { href: LEGACY_API_PREFIX + path }, 'open'));
  const download = '/super-agent/uploads/art?download=1';
  assert.ok(link(download).includes('href="' + base + download + '"'));
  assert.doesNotMatch(link('/projects/other'), /href=/);
});
