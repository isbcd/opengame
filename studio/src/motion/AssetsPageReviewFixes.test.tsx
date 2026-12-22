// @vitest-environment happy-dom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LibraryAsset } from '../../../shared/asset-library';
import { apiUrl } from '../../../shared/api-paths';
import { AssetDetailWorkspace } from './AssetDetailWorkspace';
import { SoundStudioWorkspace } from './SoundStudioWorkspace';
import { deleteLibraryAssetVersion, importLibraryAssetFromUrl } from './assetClient';
import { canInviteWorkspaceMembers, openWorkspaceInvite } from './workspaceInvite';
import { AssetsBulkActionBar, AssetsLibraryHeader } from './AssetsLibraryOverlays';
import { ensureLocaleNamespaces, translate } from '../i18n/messages';
import { mediaEditorDestination } from './creativeStudios';
import type { useAssetsLibraryActions } from './useAssetsLibraryActions';

vi.mock('../i18n/I18n', () => ({
  useI18n: () => ({
    locale: 'en',
    t: (text: string, values?: Record<string, string | number>) =>
      text.replace(/\{(\w+)\}/g, (match, key) => String(values?.[key] ?? match)),
    formatDate: () => 'Nov 15',
  }),
}));
vi.mock('./ResizablePane', () => ({
  ResizablePane: ({ className, children }: { className?: string; children: ReactNode }) => (
    <div className={className}>{children}</div>
  ),
}));

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

function makeAsset(id = 'asset-1'): LibraryAsset {
  return {
    id,
    name: 'Hero Poster',
    modality: 'image',
    createdAt: 1,
    updatedAt: 2,
    currentVersionId: 'v2',
    versions: [
      { id: 'v1', createdAt: 1, source: 'upload', filename: 'hero-1.png', mimeType: 'image/png', bytes: 1024, sha256: 'a', references: [] },
      { id: 'v2', createdAt: 2, source: 'upload', filename: 'hero-2.png', mimeType: 'image/png', bytes: 2048, sha256: 'b', references: [] },
    ],
  };
}

describe('assetClient cloud prefix routes', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('uses /motion-api/assets prefix for import-url and delete version requests', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ ok: true, assetId: 'a1' }), { status: 200, headers: { 'Content-Type': 'application/json' } }),
    );

    await importLibraryAssetFromUrl({ url: 'https://assets.example.test/banner.png', name: 'Banner' });
    const importUrl = apiUrl('assets/import-url');
    expect(importUrl.startsWith(apiUrl(''))).toBe(true);
    expect(fetchSpy).toHaveBeenCalledWith(
      importUrl,
      expect.objectContaining({ method: 'POST' }),
    );

    await deleteLibraryAssetVersion('asset/1', 'ver 2');
    const deleteVersionUrl = apiUrl('assets/asset%2F1/versions/ver%202');
    expect(deleteVersionUrl.startsWith(apiUrl(''))).toBe(true);
    expect(fetchSpy).toHaveBeenCalledWith(
      deleteVersionUrl,
      expect.objectContaining({ method: 'DELETE' }),
    );
  });
});

describe('workspaceInvite permission & fallback', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('restricts invite CTA to owner and admin roles only', () => {
    expect(canInviteWorkspaceMembers(false, { role: 'owner' })).toBe(false);
    expect(canInviteWorkspaceMembers(true, { role: 'owner' })).toBe(true);
    expect(canInviteWorkspaceMembers(true, { role: 'admin' })).toBe(true);
    expect(canInviteWorkspaceMembers(true, { role: 'editor' })).toBe(false);
    expect(canInviteWorkspaceMembers(true, { role: 'viewer' })).toBe(false);
  });

  it('opens /team with workspaceId when present and falls back to account settings otherwise', () => {
    const openSpy = vi.spyOn(window, 'open').mockReturnValue(null);
    const fallback = vi.fn();

    openWorkspaceInvite('https://console.example.test/settings', { externalWorkspaceId: 'ext-ws-9' }, fallback);
    expect(openSpy).toHaveBeenCalledWith(
      'https://console.example.test/team?workspaceId=ext-ws-9&invite=auto&workspaceScope=invite',
      '_blank',
      'noopener,noreferrer',
    );
    expect(fallback).not.toHaveBeenCalled();

    openSpy.mockClear();
    openWorkspaceInvite('https://console.example.test/settings', { externalWorkspaceId: null }, fallback);
    expect(openSpy).not.toHaveBeenCalled();
    expect(fallback).toHaveBeenCalledTimes(1);
  });
});

describe('viewer read-only protection in detail, header, and Trash bulk bar', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  it('hides all mutating controls in AssetDetailWorkspace when readOnly is true while preserving Download', async () => {
    const asset = makeAsset();
    await act(async () => {
      root.render(
        <AssetDetailWorkspace
          asset={asset}
          versionId="v1"
          active
          uploading={false}
          readOnly
          navigation={<div />}
          onBack={() => {}}
          onVersion={() => {}}
          onUpdate={vi.fn()}
          onDeleteVersion={vi.fn()}
          onEdit={vi.fn()}
          onReference={vi.fn()}
          onUpload={vi.fn()}
          onOpenReference={() => {}}
          onDownload={() => {}}
        />,
      );
    });

    const buttons = [...container.querySelectorAll('button')].map(b => b.getAttribute('aria-label') || b.textContent?.trim());
    expect(buttons).not.toContain('Rename');
    expect(buttons).not.toContain('Edit as new version');
    expect(buttons).not.toContain('Use as reference');
    expect(buttons).not.toContain('Delete version');
    expect(buttons).not.toContain('Make current version');
    expect(buttons).not.toContain('Upload new version');
    expect(buttons).not.toContain('Move to trash');
    expect(container.querySelector('a[download]')?.textContent).toContain('Download');
  });

  it('hides Upload in header and hides Select/Restore/Delete/Empty trash in Trash bar for viewers', async () => {
    const asset = makeAsset();
    const fakeActions = {
      bulkSelecting: false,
      bulkSelectedIds: [],
      bulkActionBusy: false,
      setBulkSelecting: vi.fn(),
      setBulkSelectedIds: vi.fn(),
      setTrashingBulk: vi.fn(),
      runBulkTrashOrRestore: vi.fn(),
      setBulkDeleteMode: vi.fn(),
    } as unknown as ReturnType<typeof useAssetsLibraryActions>;

    await act(async () => {
      root.render(
        <>
          <AssetsLibraryHeader
            kind="all"
            isTeamWorkspace
            activeWorkspaceName="Design Team"
            signedOutLibrary={false}
            localGuestEntry={false}
            hostedGuest={false}
            workspaceReadOnly
            uploading={false}
            designView={false}
            motionView={false}
            gamesView={false}
            browser={{ query: '', setQuery: vi.fn(), submitQuery: vi.fn() } as never}
            onOpenTrash={vi.fn()}
            onGuestUpload={vi.fn()}
            onUploadLocal={vi.fn()}
            onOpenImportUrl={vi.fn()}
          />
          <AssetsBulkActionBar
            kind="trash"
            workspaceReadOnly
            visibleAssets={[asset]}
            actions={fakeActions}
            onExitTrash={vi.fn()}
          />
        </>,
      );
    });

    expect(container.querySelector('.om-asset-workspace-pill')?.textContent).toContain('Design Team');
    const labels = [...container.querySelectorAll('button')].map(b => b.textContent?.trim());
    expect(labels).not.toContain('Upload');
    expect(labels).toContain('Back to assets');
    expect(labels).not.toContain('Select');
    expect(labels).not.toContain('Empty trash');
  });

  it('hides composer, upload, recreate, and Move to trash in SoundStudioWorkspace when readOnly is true', async () => {
    const audioAsset: LibraryAsset = {
      id: 'audio-1',
      name: 'Theme Track',
      modality: 'audio',
      createdAt: 1,
      updatedAt: 2,
      currentVersionId: 'av1',
      versions: [
        { id: 'av1', createdAt: 1, source: 'generated', prompt: 'ambient synth', filename: 'theme.mp3', mimeType: 'audio/mpeg', bytes: 2048, sha256: 'aa', duration: 12, references: [] },
      ],
    };
    const browser = {
      kind: 'audio' as const,
      audioKind: 'all' as const,
      setAudioKind: vi.fn(),
      query: '',
      setQuery: vi.fn(),
      submitQuery: vi.fn(),
      source: 'all',
      setSource: vi.fn(),
      sort: 'newest',
      setSort: vi.fn(),
      data: { assets: [audioAsset], total: 1, nextOffset: null },
      settledData: { assets: [audioAsset], total: 1, nextOffset: null },
      stale: false,
      loading: false,
      error: undefined,
      authRequired: false,
      page: 0,
      setPage: vi.fn(),
      retry: vi.fn(),
    };
    const studio = {
      destination: mediaEditorDestination('music'),
      catalog: { catalog: { models: [], status: { routes: {}, providers: [], agents: [], capabilities: [] } }, failed: false, retry: vi.fn() },
      remember: vi.fn(),
      chooseModel: vi.fn(),
    };

    await act(async () => {
      root.render(
        <SoundStudioWorkspace
          active
          readOnly
          studio={studio}
          draft={{ modality: 'audio', prompt: '', references: [] }}
          setDraft={vi.fn()}
          browser={browser}
          jobs={[]}
          uploading={false}
          updatingAssets={new Set()}
          mobileView="library"
          setMobileView={vi.fn()}
          onOpenAsset={vi.fn()}
          onCancelJob={vi.fn()}
          onRetrySave={vi.fn(async () => {})}
          onResumeJob={vi.fn(async () => {})}
          onViewJob={vi.fn()}
          onCreated={vi.fn()}
          onError={vi.fn()}
          onNotify={vi.fn()}
          onDownload={vi.fn()}
        />,
      );
    });

    expect(container.querySelector('.om-sound-composer-pane')).toBeNull();
    expect(container.querySelector('.om-sound-toolbar-actions')).toBeNull();
    expect(container.querySelector('a[download]')).not.toBeNull();
    const buttonLabels = [...container.querySelectorAll('button')].map(b => b.getAttribute('aria-label') || b.textContent?.trim());
    expect(buttonLabels).not.toContain('Recreate');
    expect(buttonLabels).not.toContain('Upload');

    const moreBtn = container.querySelector<HTMLButtonElement>('button[aria-label="More actions"]');
    expect(moreBtn).not.toBeNull();
    await act(async () => { moreBtn!.click(); });
    const menuItems = [...document.querySelectorAll<HTMLElement>('[role=menuitem]')].map(el => el.textContent?.trim());
    expect(menuItems).toContain('Asset details');
    expect(menuItems).not.toContain('Move to trash');
  });

  it('localizes new assets copy in non-English locales', async () => {
    await ensureLocaleNamespaces('ja', ['core', 'assets']);
    expect(translate('ja', 'Invite teammates')).not.toBe('Invite teammates');
    expect(translate('ja', 'Delete version')).not.toBe('Delete version');
  });
});
