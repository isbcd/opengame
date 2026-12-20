// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { apiUrl } from '../../../shared/api-paths';
import type { SuperAgentArtifact } from '../../../shared/super-agent';
import { I18nProvider } from '../i18n/I18n';
import * as ArtifactCardModule from './ArtifactDeliverableCard';
import {
  DeliverablesTurnGroup,
  shouldRenderDeliverableKitBundle,
} from './DeliverableKitBundleCard';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const prototypeArtifact: SuperAgentArtifact = {
  id: 'design:p1',
  kind: 'design-project',
  title: 'White Musk Landing Page',
  projectId: 'p1',
  createdAt: 1,
  updatedAt: 2,
};

const motionProjectArtifact: SuperAgentArtifact = {
  id: 'motion:m1',
  kind: 'motion-project',
  title: 'White Musk 15s Film',
  projectId: 'm1',
  createdAt: 2,
  updatedAt: 3,
};

const motionExportArtifact: SuperAgentArtifact = {
  id: 'export:m1',
  kind: 'motion-export',
  title: 'Motion · MP4',
  projectId: 'm1',
  createdAt: 3,
  updatedAt: 4,
};

const zipDownloadUrl = apiUrl('scenarios/bundles/b1/file');

const zipArtifact: SuperAgentArtifact = {
  id: 'zip:kit',
  kind: 'workspace-file',
  title: 'white-musk-kit.zip',
  filePath: 'white-musk-kit.zip',
  downloadUrl: zipDownloadUrl,
  createdAt: 4,
  updatedAt: 5,
};

const imageArtifact: SuperAgentArtifact = {
  id: 'img:1',
  kind: 'asset-image',
  title: 'Hero Bottle Shot',
  assetId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  versionId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  createdAt: 5,
  updatedAt: 6,
};

describe('DeliverableKitBundleCard', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.restoreAllMocks();
  });

  it('activates only for multi-deliverable full kits and leaves single or plain motion runs untouched', () => {
    expect(shouldRenderDeliverableKitBundle([prototypeArtifact])).toBe(false);
    expect(shouldRenderDeliverableKitBundle([motionProjectArtifact, motionExportArtifact])).toBe(false);
    expect(shouldRenderDeliverableKitBundle([prototypeArtifact, motionProjectArtifact])).toBe(true);
    expect(shouldRenderDeliverableKitBundle([motionProjectArtifact, zipArtifact])).toBe(true);
    expect(shouldRenderDeliverableKitBundle([prototypeArtifact, motionProjectArtifact, motionExportArtifact, zipArtifact])).toBe(true);
  });

  it('renders a unified 1-click full-kit card with ZIP download and interactive deliverable rows', async () => {
    const downloadSpy = vi.spyOn(ArtifactCardModule, 'triggerFetchDownload').mockResolvedValue('white-musk-kit.zip');
    const onOpenArtifactId = vi.fn();
    const onNotify = vi.fn();
    const onOpenInDesignStudio = vi.fn();

    const heroDeliverables = [prototypeArtifact, motionProjectArtifact, motionExportArtifact, zipArtifact];
    const supportingAssets = [imageArtifact];

    await act(async () => {
      root.render(
        <I18nProvider initialLocale="zh-CN">
          <DeliverablesTurnGroup
            deliverableArtifacts={[...heroDeliverables, ...supportingAssets]}
            heroDeliverables={heroDeliverables}
            supportingAssets={supportingAssets}
            heroPreviewGallery={[]}
            useHeroSingleLayout={false}
            chatId="chat-kit-1"
            chatTitle="White Musk Campaign"
            activeViewerArtifactId="design:p1"
            onOpenArtifactId={onOpenArtifactId}
            onNotify={onNotify}
            onOpenInDesignStudio={onOpenInDesignStudio}
          />
        </I18nProvider>,
      );
    });

    const bundle = host.querySelector('[data-kit-bundle-card]');
    expect(bundle).not.toBeNull();
    expect(bundle?.textContent).toContain('全套产物已就绪');
    expect(bundle?.textContent).toContain('White Musk Campaign');
    expect(bundle?.textContent).toContain('一键下载全套 ZIP');
    expect(bundle?.querySelector('[data-artifact-id="design:p1"]')?.getAttribute('data-active')).toBe('true');

    // Clicking a deliverable row previews it in the right pane
    const motionRowBtn = bundle!.querySelector<HTMLButtonElement>('[data-artifact-id="motion:m1"] .om-sa-kit-bundle-row-main')!;
    await act(async () => motionRowBtn.click());
    expect(onOpenArtifactId).toHaveBeenCalledWith('motion:m1');

    // Clicking the primary CTA triggers 1-click ZIP download
    const zipBtn = bundle!.querySelector<HTMLButtonElement>('.om-sa-kit-bundle-primary')!;
    await act(async () => zipBtn.click());
    expect(downloadSpy).toHaveBeenCalledWith(zipDownloadUrl, 'white-musk-kit.zip');
    expect(onNotify).toHaveBeenCalledWith(expect.stringContaining('white-musk-kit.zip'), 'info');
  });
});
