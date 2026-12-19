// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildStaticPreviewSrcDoc,
  STATIC_PREVIEW_STYLE_ATTR,
} from '../../../packages/opendesign-studio/src/components/cloud/preview-stylesheets';
import { CloudSpeakerNotes } from '../../../packages/opendesign-studio/src/components/cloud/CloudSpeakerNotes';
import { CloudWorkspace } from '../../../packages/opendesign-studio/src/components/cloud/CloudWorkspace';
import { OpenDesignLocaleProvider } from '../../../packages/opendesign-studio/src/i18n';
import { OpenDesignRouterProvider } from '../../../packages/opendesign-studio/src/router';
import { createDesignCloudClient, type DesignCloudClient } from '../../../packages/opendesign-studio/src/providers/design-cloud-client';
import type { DesignCloudProjectController } from '../../../packages/opendesign-studio/src/providers/design-cloud-controller';
import {
  collectPreviewSlideElements,
  estimateHtmlSlideCount,
  extractSpeakerNotesFromHtml,
  focusPreviewSlide,
} from '../../../packages/opendesign-studio/src/runtime/speaker-notes';
import { isVisualOutlineNode } from '../../../packages/opendesign-studio/src/edit-mode/cloud-visual-engine';

const activeRoots: Array<{ root: Root; container: HTMLElement }> = [];
(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(async () => {
  vi.unstubAllGlobals();
  while (activeRoots.length > 0) {
    const entry = activeRoots.pop()!;
    await act(async () => {
      entry.root.unmount();
    });
    entry.container.remove();
  }
});

async function flushUi(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await new Promise(resolve => setTimeout(resolve, 0));
  });
}

function setTextareaValue(textarea: HTMLTextAreaElement, value: string): void {
  const descriptor = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value');
  descriptor?.set?.call(textarea, value);
  textarea.dispatchEvent(new Event('input', { bubbles: true }));
  textarea.dispatchEvent(new Event('change', { bubbles: true }));
}

describe('OPEND-7955 static scriptless preview visibility', () => {
  const policy = "default-src 'none'; style-src 'unsafe-inline' blob:; img-src data: blob:; font-src data: blob:; base-uri 'none'";

  it('injects static reveal fallback CSS without relaxing CSP or mutating source HTML', () => {
    const sourceHtml = [
      '<!doctype html><html><head><style>',
      '.reveal { opacity: 0; transform: translateY(18px); filter: blur(6px); }',
      '.reveal.is-in { opacity: 1; transform: none; filter: none; }',
      '</style></head><body>',
      '<section class="wrap hero reveal"><h1>Calmer infrastructure</h1></section>',
      '<script>document.querySelectorAll(".reveal").forEach(el => el.classList.add("is-in"));</script>',
      '</body></html>',
    ].join('\n');

    const srcDoc = buildStaticPreviewSrcDoc(sourceHtml, policy);
    expect(srcDoc).toContain(`<meta http-equiv="Content-Security-Policy" content="${policy}">`);
    expect(srcDoc).toContain(`<style ${STATIC_PREVIEW_STYLE_ATTR}="1">`);
    expect(srcDoc).toContain('html:root body .reveal');
    expect(srcDoc).toContain('html:root body [data-reveal]');
    // Ensure style is injected right before </body>, after author styles, without !important.
    const styleIdx = srcDoc.indexOf(`<style ${STATIC_PREVIEW_STYLE_ATTR}="1">`);
    const bodyCloseIdx = srcDoc.indexOf('</body>');
    expect(styleIdx).toBeGreaterThan(srcDoc.indexOf('</style>'));
    expect(styleIdx).toBeLessThan(bodyCloseIdx);
    const injectedStyle = srcDoc.slice(styleIdx, bodyCloseIdx);
    expect(injectedStyle).not.toContain('!important');
  });

  it('ignores </body> tokens inside script strings when inserting static preview CSS', () => {
    const sourceHtml = '<html><head></head><body><script>const s = "</body>";</script><main class="reveal">Hi</main></body></html>';
    const srcDoc = buildStaticPreviewSrcDoc(sourceHtml, policy);
    const styleIdx = srcDoc.indexOf(`<style ${STATIC_PREVIEW_STYLE_ATTR}="1">`);
    expect(styleIdx).toBeGreaterThan(srcDoc.indexOf('</main>'));
    expect(styleIdx).toBeLessThan(srcDoc.lastIndexOf('</body>'));
  });

  it('marks the injected static preview style element as non-visual-editable', () => {
    const styleEl = document.createElement('style');
    styleEl.setAttribute(STATIC_PREVIEW_STYLE_ATTR, '1');
    expect(isVisualOutlineNode(styleEl)).toBe(true);
  });
});

describe('OPEND-7956 speaker notes slide count and preview synchronization', () => {
  it('counts whole slide class tokens and ignores slide-chrome / slide-inner helpers', () => {
    const html = [
      '<html><head><style>.slide { height: 100vh; }</style></head><body>',
      '<div class="deck">',
      '  <section class="slide paper"><div class="slide-chrome">1</div><div class="slide-inner">A</div></section>',
      '  <section class="slide ink"><div class="slide-chrome">2</div><div class="slide-inner">B</div></section>',
      '  <section class="slide paper"><div class="slide-chrome">3</div><div class="slide-inner">C</div></section>',
      '</div>',
      '<script>const fake = "<section class=\\"slide\\"></section>";</script>',
      '</body></html>',
    ].join('\n');
    expect(estimateHtmlSlideCount(html)).toBe(3);
  });

  it('scrolls the preview iframe window to the selected slide in stacked decks', () => {
    const doc = document.implementation.createHTMLDocument('deck');
    doc.body.innerHTML = Array.from({ length: 10 }, (_, idx) =>
      `<section class="slide paper" data-idx="${idx + 1}">Slide ${idx + 1}</section>`,
    ).join('');

    const slides = collectPreviewSlideElements(doc);
    expect(slides).toHaveLength(10);

    slides.forEach((slide, idx) => {
      slide.getBoundingClientRect = () => ({
        x: 0,
        y: 24 + idx * 289,
        top: 24 + idx * 289,
        left: 0,
        right: 1280,
        bottom: 24 + (idx + 1) * 289,
        width: 1280,
        height: 265,
        toJSON: () => ({}),
      });
    });

    const scrollTo = vi.fn();
    Object.defineProperty(doc, 'defaultView', {
      configurable: true,
      value: {
        scrollX: 0,
        scrollY: 0,
        scrollTo,
        getComputedStyle: () => ({
          position: 'relative',
          display: 'block',
          visibility: 'visible',
          opacity: '1',
          overflowY: 'visible',
          overflow: 'visible',
        }),
      },
    });

    // Slide 7 (0-based index 6) -> top = 24 + 6 * 289 = 1758
    expect(focusPreviewSlide(doc, 6)).toBe(true);
    expect(scrollTo).toHaveBeenCalledWith(0, 1758);

    // Returning to Slide 1 (index 0, top <= 48) scrolls cleanly back to 0
    scrollTo.mockClear();
    expect(focusPreviewSlide(doc, 0)).toBe(true);
    expect(scrollTo).toHaveBeenCalledWith(0, 0);
  });

  it('activates the target slide in overlaid single-active-slide decks', () => {
    const doc = document.implementation.createHTMLDocument('overlay-deck');
    doc.body.innerHTML = [
      '<section class="slide active" data-slide-id="1">S1</section>',
      '<section class="slide" data-slide-id="2">S2</section>',
      '<section class="slide" data-slide-id="3">S3</section>',
    ].join('');

    const slides = collectPreviewSlideElements(doc);
    Object.defineProperty(doc, 'defaultView', {
      configurable: true,
      value: {
        scrollX: 0,
        scrollY: 0,
        scrollTo: vi.fn(),
        getComputedStyle: (el: Element) => ({
          position: 'absolute',
          display: 'flex',
          visibility: el.classList.contains('active') ? 'visible' : 'hidden',
          opacity: el.classList.contains('active') ? '1' : '0',
          overflowY: 'hidden',
          overflow: 'hidden',
        }),
      },
    });

    expect(focusPreviewSlide(doc, 2)).toBe(true);
    expect(slides[0]!.classList.contains('active')).toBe(false);
    expect(slides[0]!.hasAttribute('data-od-preview-active-slide')).toBe(false);
    expect(slides[2]!.classList.contains('active')).toBe(true);
    expect(slides[2]!.getAttribute('data-od-preview-active-slide')).toBe('1');
  });
});

describe('OPEND-7957 speaker notes per-slide draft retention', () => {
  const fiveSlideDeck = [
    '<!doctype html><html><body><div class="deck">',
    '<section class="slide">1</section>',
    '<section class="slide">2</section>',
    '<section class="slide">3</section>',
    '<section class="slide">4</section>',
    '<section class="slide">5</section>',
    '</div><script type="application/json" id="speaker-notes">["", "Saved note 2"]</script></body></html>',
  ].join('');

  it('retains unsaved drafts when switching slides and saves all dirty slides together', async () => {
    const savedPayloads: string[] = [];
    const onSlideChange = vi.fn();
    const client = {
      readProjectFileText: vi.fn(async () => fiveSlideDeck),
    } as unknown as DesignCloudClient;
    const controller = {
      saveSnapshot: vi.fn(async (input: { puts: Array<{ content: string }> }) => {
        savedPayloads.push(input.puts[0]!.content);
        return {};
      }),
    } as unknown as DesignCloudProjectController;

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    activeRoots.push({ root, container });

    await act(async () => {
      root.render(
        <OpenDesignLocaleProvider locale="zh-CN">
          <CloudSpeakerNotes
            client={client}
            controller={controller}
            projectId="proj-1"
            filePath="index.html"
            headRevision="rev-1"
            readOnly={false}
            onSlideChange={onSlideChange}
          />
        </OpenDesignLocaleProvider>,
      );
    });
    await flushUi();

    const textarea = container.querySelector('textarea[aria-label="演讲者备注"]') as HTMLTextAreaElement | null;
    expect(textarea).not.toBeNull();
    expect(textarea!.value).toBe('');

    const nextBtn = () => container.querySelector('button[aria-label="下一页"]') as HTMLButtonElement;
    const prevBtn = () => container.querySelector('button[aria-label="上一页"]') as HTMLButtonElement;

    // Type unsaved draft on Slide 1, switch to Slide 2, then switch back to Slide 1.
    await act(async () => {
      setTextareaValue(textarea!, 'Unsaved draft on slide 1');
    });
    await act(async () => {
      nextBtn().click();
    });
    expect(onSlideChange).toHaveBeenLastCalledWith(1);
    expect(textarea!.value).toBe('Saved note 2');

    await act(async () => {
      prevBtn().click();
    });
    expect(onSlideChange).toHaveBeenLastCalledWith(0);
    expect(textarea!.value).toBe('Unsaved draft on slide 1');

    // Edit Slide 3 as well, then click Save from Slide 3 and verify both Slide 1 and Slide 3 persist.
    await act(async () => {
      nextBtn().click();
    });
    await act(async () => {
      nextBtn().click();
    });
    expect(onSlideChange).toHaveBeenLastCalledWith(2);
    await act(async () => {
      setTextareaValue(textarea!, 'Unsaved draft on slide 3');
    });

    const saveBtn = Array.from(container.querySelectorAll('button')).find(
      btn => btn.textContent?.includes('保存备注'),
    ) as HTMLButtonElement | undefined;
    expect(saveBtn).toBeDefined();
    expect(saveBtn!.disabled).toBe(false);
    await act(async () => {
      saveBtn!.click();
    });
    await flushUi();

    expect(savedPayloads).toHaveLength(1);
    const persisted = extractSpeakerNotesFromHtml(savedPayloads[0]!, 5);
    expect(persisted[0]).toBe('Unsaved draft on slide 1');
    expect(persisted[1]).toBe('Saved note 2');
    expect(persisted[2]).toBe('Unsaved draft on slide 3');
  });
});

describe('OPEND-7958 cloud client archive endpoints use /api/design/* prefix', () => {
  it('routes negotiate, blob upload, finalize, and delete through /api/design/workspaces/:id/archives/*', async () => {
    const calls: Array<{ url: string; method: string }> = [];
    const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      calls.push({ url, method: init?.method ?? 'GET' });
      return new Response(JSON.stringify({ ok: true, status: 'ready_to_finalize', missing: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });
    vi.stubGlobal('fetch', mockFetch);

    const client = createDesignCloudClient('ws_team_1');

    await client.negotiateArchive({
      sourceProjectId: 'p1',
      title: 'Demo',
      files: [{ path: 'index.html', sha256: 'a'.repeat(64), sizeBytes: 12 }],
    });
    await client.uploadArchiveBlob('a'.repeat(64), new Uint8Array([1, 2, 3]), { contentType: 'text/html' });
    await client.finalizeArchive({
      sourceProjectId: 'p1',
      title: 'Demo',
      files: [{ path: 'index.html', sha256: 'a'.repeat(64), sizeBytes: 12 }],
    });
    await client.deleteImportedCloudProject('proj_99');

    expect(calls.map(c => `${c.method} ${new URL(c.url, 'http://127.0.0.1:5173').pathname}`)).toEqual([
      'POST /api/design/workspaces/ws_team_1/archives/negotiate',
      `PUT /api/design/workspaces/ws_team_1/archives/blobs/${'a'.repeat(64)}`,
      'POST /api/design/workspaces/ws_team_1/archives/finalize',
      'DELETE /api/design/workspaces/ws_team_1/archives/projects/proj_99',
    ]);
  });
});

describe('OPEND-7989 source edit, externalRevision sync, reload, and version history consistency', () => {
  const fullCapabilities = {
    canWrite: true,
    canComment: true,
    canFork: true,
    canRestoreVersion: true,
    canExport: true,
    canPublish: true,
    canStopShare: true,
    canManageProject: true,
  };

  function createCloudBackendMock() {
    const projectId = 'proj_7989_ui';
    const workspaceId = 'ws_personal_7989';
    const versions: Array<{
      version_id: string;
      project_id: string;
      shelf_revision: string;
      source: 'init' | 'manual' | 'agent';
      label: string;
      summary: string;
      restored_from_version_id: null;
      request_id: string;
      created_by_app_user_id: string;
      created_by_member_id: string;
      files_manifest: Array<{ path: string; sizeBytes: number; blobSha256: string; contentType: string }>;
      created_at: string;
      html: string;
    }> = [];

    function pushVersion(source: 'init' | 'manual' | 'agent', html: string) {
      const rev = String(versions.length + 1);
      const versionId = `ver_${rev}`;
      const manifest = [
        { path: 'index.html', sizeBytes: html.length, blobSha256: rev.repeat(64).slice(0, 64), contentType: 'text/html; charset=utf-8' },
        { path: 'styles.css', sizeBytes: 18, blobSha256: 'b'.repeat(64), contentType: 'text/css; charset=utf-8' },
      ];
      versions.push({
        version_id: versionId,
        project_id: projectId,
        shelf_revision: rev,
        source,
        label: `v${rev}`,
        summary: source,
        restored_from_version_id: null,
        request_id: `req_${rev}`,
        created_by_app_user_id: 'usr_1',
        created_by_member_id: 'mem_1',
        files_manifest: manifest,
        created_at: new Date().toISOString(),
        html,
      });
      return versions.at(-1)!;
    }

    pushVersion('init', '<!doctype html><html><body><h1>Initial Title</h1></body></html>');

    const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const url = new URL(rawUrl, 'http://127.0.0.1:5173');
      const method = (init?.method ?? 'GET').toUpperCase();
      const current = versions.at(-1)!;

      if (method === 'GET' && url.pathname === `/api/design/projects/${projectId}`) {
        return new Response(JSON.stringify({
          projectId,
          workspaceId,
          ownerMemberId: 'mem_1',
          visibility: 'private',
          projectMode: 'editable',
          isOwner: true,
          capabilities: fullCapabilities,
          title: 'Fixture Project',
          description: '',
          templateId: null,
          entryPath: 'index.html',
          headRevision: current.shelf_revision,
          currentVersionId: current.version_id,
          createdAt: current.created_at,
          updatedAt: current.created_at,
          filesManifest: current.files_manifest,
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }

      if (method === 'GET' && url.pathname === `/api/design/projects/${projectId}/state`) {
        return new Response(JSON.stringify({
          projectId,
          headRevision: current.shelf_revision,
          currentVersionId: current.version_id,
          updatedAt: current.created_at,
          versionCount: versions.length,
          openCommentCount: 0,
          capabilities: fullCapabilities,
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }

      if (method === 'GET' && url.pathname === `/api/design/projects/${projectId}/versions`) {
        const ordered = [...versions].reverse().map(({ html: _html, ...row }) => row);
        return new Response(JSON.stringify(ordered), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }

      if (method === 'GET' && url.pathname === `/api/design/projects/${projectId}/comments`) {
        return new Response(JSON.stringify([]), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }

      if (method === 'GET' && url.pathname === `/api/design/projects/${projectId}/file`) {
        const reqVersionId = url.searchParams.get('versionId');
        const reqPath = url.searchParams.get('filePath');
        const ver = (reqVersionId ? versions.find(v => v.version_id === reqVersionId) : current) ?? current;
        const body = reqPath === 'styles.css' ? 'h1 { color: #222; }' : ver.html;
        return new Response(body, { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
      }

      if (method === 'POST' && url.pathname === `/api/design/projects/${projectId}/preview-token`) {
        return new Response(JSON.stringify({ error: { code: 'PREVIEW_UNAVAILABLE', message: 'Fallback to /file' } }), {
          status: 503,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      if (method === 'POST' && url.pathname === `/api/design/projects/${projectId}/snapshot`) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { puts?: Array<{ path: string; content: string }>; source?: 'manual' | 'visual' };
        const putHtml = body.puts?.find(p => p.path === 'index.html')?.content ?? current.html;
        const next = pushVersion(body.source === 'visual' ? 'manual' : 'manual', putHtml);
        const { html: _html, ...versionRow } = next;
        return new Response(JSON.stringify({
          applied: true,
          idempotentReplay: false,
          versionId: next.version_id,
          revision: next.shelf_revision,
          version: versionRow,
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }

      return new Response(JSON.stringify({ error: { code: 'NOT_FOUND', message: url.pathname } }), {
        status: 404,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    return { projectId, workspaceId, versions, pushVersion, mockFetch };
  }

  it('keeps preview, reload, reopen, and version history aligned across manual source edits and agent externalRevision updates', async () => {
    const backend = createCloudBackendMock();
    vi.stubGlobal('fetch', backend.mockFetch);

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    activeRoots.push({ root, container });

    const context = {
      workspaceId: backend.workspaceId,
      workspaceName: 'Personal',
      workspaceType: 'personal' as const,
      workspaceMemberId: 'mem_1',
      role: 'owner' as const,
      memberStatus: 'active' as const,
      lifecycleState: 'active' as const,
      effectiveWriteAccess: 'writable' as const,
      permissions: { canShareProjects: true, canWriteSyncedFiles: true },
    };

    const renderWorkspace = async (externalRevision: string, externalReloadKey: number) => {
      await act(async () => {
        root.render(
          <OpenDesignLocaleProvider locale="en">
            <OpenDesignRouterProvider
              route={{ kind: 'project', projectId: backend.projectId, fileName: 'index.html' }}
              onNavigate={() => {}}
            >
              <CloudWorkspace
                context={context}
                workspaceMemberId="mem_1"
                pilotEnabled={false}
                externalRevision={externalRevision}
                externalReloadKey={externalReloadKey}
                select={async () => {}}
                logout={async () => {}}
                refreshSession={async () => {}}
              />
            </OpenDesignRouterProvider>
          </OpenDesignLocaleProvider>,
        );
      });
      await flushUi();
      await flushUi();
    };

    // Initial render shows v1 in preview iframe.
    await renderWorkspace('1:100', 0);
    const initialIframe = container.querySelector('iframe');
    expect(initialIframe?.getAttribute('srcdoc')).toContain('Initial Title');

    // Switch to Source tab, edit h1, and Save.
    const sourceTab = Array.from(container.querySelectorAll('button')).find(btn => btn.textContent?.includes('Code') || btn.textContent?.includes('Source'));
    expect(sourceTab).toBeTruthy();
    await act(async () => {
      sourceTab!.click();
    });
    await flushUi();

    const textarea = container.querySelector('textarea');
    expect(textarea?.value).toContain('Initial Title');
    await act(async () => {
      setTextareaValue(textarea!, '<!doctype html><html><body><h1>Edited H1 Manual</h1></body></html>');
    });
    await flushUi();

    const saveBtn = Array.from(container.querySelectorAll('button')).find(btn => btn.textContent?.trim() === 'Save');
    expect(saveBtn).toBeTruthy();
    await act(async () => {
      saveBtn!.click();
    });
    await flushUi();
    await flushUi();

    // Switch back to Preview tab -> must show Edited H1 Manual (not Initial Title).
    const previewTab = Array.from(container.querySelectorAll('button')).find(btn => btn.textContent?.includes('Preview'));
    expect(previewTab).toBeTruthy();
    await act(async () => {
      previewTab!.click();
    });
    await flushUi();
    expect(container.querySelector('iframe')?.getAttribute('srcdoc')).toContain('Edited H1 Manual');

    // Simulate agent committing v3 remotely and updating externalRevision -> preview immediately updates.
    backend.pushVersion('agent', '<!doctype html><html><body><h1>Agent H1 Update</h1></body></html>');
    await renderWorkspace('3:300', 0);
    await flushUi();
    expect(container.querySelector('iframe')?.getAttribute('srcdoc')).toContain('Agent H1 Update');

    // Simulate outer ArtifactBrowserPane Reload button incrementing externalReloadKey -> still shows v3.
    await renderWorkspace('3:300', 1);
    await flushUi();
    expect(container.querySelector('iframe')?.getAttribute('srcdoc')).toContain('Agent H1 Update');

    // Open Version History panel -> all 3 versions (v3, v2, v1) are listed and readable.
    const historyBtn = Array.from(container.querySelectorAll('button')).find(btn =>
      (btn.getAttribute('aria-label') || btn.getAttribute('title') || '').toLowerCase().includes('version'),
    );
    expect(historyBtn).toBeTruthy();
    await act(async () => {
      historyBtn!.click();
    });
    await flushUi();
    await flushUi();
    expect(container.textContent).toContain('v3');
    expect(container.textContent).toContain('v2');
    expect(container.textContent).toContain('v1');
  });
});
