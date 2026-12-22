// @vitest-environment happy-dom
import { act, useEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CloudProjectActions as CollabCloudProjectActions } from '../../../packages/opendesign-studio/src/collab/CloudProjectActions';
import { cloudLabels } from '../../../packages/opendesign-studio/src/collab/cloud-labels';
import { PresenceBar } from '../../../packages/opendesign-studio/src/collab/PresenceBar';
import {
  canOpenBrowserConsole,
  openBrowserMembersConsole,
} from '../../../packages/opendesign-studio/src/collab/browser-workspace';
import { isBrowserWorkspace } from '../../../packages/opendesign-studio/src/collab/workspace-identity';
import { CloudCommentStream } from '../../../packages/opendesign-studio/src/comments/CloudCommentStream';
import { useCloudComments, type CloudCommentScope } from '../../../packages/opendesign-studio/src/comments/useCloudComments';
import { teamConsoleUrl } from '../../../packages/opendesign-studio/src/components/EntryNavRail';
import { CloudProjectActions } from '../../../packages/opendesign-studio/src/components/cloud/CloudProjectActions';
import { CloudStudio } from '../../../packages/opendesign-studio/src/components/cloud/CloudStudio';
import { projectMoveCopy } from '../../../packages/opendesign-studio/src/components/cloud/project-move-copy';
import { CloudVisualEditPanel } from '../../../packages/opendesign-studio/src/components/cloud/CloudVisualEditPanel';
import { CloudWorkspaceSwitcher } from '../../../packages/opendesign-studio/src/components/cloud/CloudWorkspaceSwitcher';
import { useCloudWorkspaceSession } from '../../../packages/opendesign-studio/src/components/cloud/useCloudWorkspaceSession';
import { workspaceReadOnlyState } from '../../../packages/opendesign-studio/src/components/cloud/workspace-readonly-copy';
import {
  applyVisualPatchToHtml,
  canDeleteVisualElement,
  describeVisualElement,
} from '../../../packages/opendesign-studio/src/edit-mode/cloud-visual-engine';
import { OpenDesignLocaleProvider } from '../../../packages/opendesign-studio/src/i18n';
import { OPEN_DESIGN_MESSAGES } from '../../../packages/opendesign-studio/src/i18n/messages';
import {
  DesignCloudApiError,
  type DesignCloudClient,
  type DesignCommentRecord,
  type DesignProjectDetail,
  type DesignProjectState,
  type DesignProjectSummary,
} from '../../../packages/opendesign-studio/src/providers/design-cloud-client';
import { createDesignCloudProjectController } from '../../../packages/opendesign-studio/src/providers/design-cloud-controller';
import {
  installWorkbenchHost,
  workbenchHost,
  type WorkbenchHost,
} from '../../../packages/opendesign-studio/src/platform/hosted-runtime';
import type { WorkspaceCollabContext } from '../../../packages/opendesign-studio/src/shims/contracts';

const activeRoots: Array<{ root: Root; container: HTMLElement }> = [];
(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(async () => {
  vi.useRealTimers();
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

function mount(node: React.ReactNode): { root: Root; container: HTMLElement } {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  activeRoots.push({ root, container });
  act(() => {
    root.render(node);
  });
  return { root, container };
}

function setTextareaValue(textarea: HTMLTextAreaElement, value: string): void {
  const descriptor = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value');
  descriptor?.set?.call(textarea, value);
  textarea.dispatchEvent(new Event('input', { bubbles: true }));
  textarea.dispatchEvent(new Event('change', { bubbles: true }));
}

function makeDualSessionResponse(activeWorkspaceId: string, includeTeam = true, teamWriteAccess: 'writable' | 'read_only' | 'unknown' = 'writable') {
  return {
    authenticated: true,
    user: {
      authUserId: 'oidc_u1',
      appUserId: 'app_u1',
      displayName: 'Author One',
      email: 'author@example.test',
      avatarUrl: null,
    },
    activeWorkspaceId,
    canSwitchWorkspace: includeTeam,
    amrConsoleUrl: 'https://open-design.ai/cloud',
    workspaces: [
      {
        workspaceId: 'ws_personal',
        workspaceName: 'Personal',
        workspaceType: 'personal' as const,
        workspaceMemberId: 'mem_personal',
        role: 'owner' as const,
        lifecycleState: 'active' as const,
        effectiveWriteAccess: 'writable' as const,
        isDefault: true,
      },
      ...(includeTeam
        ? [{
            workspaceId: 'ws_team',
            workspaceName: 'Design Team',
            workspaceType: 'team' as const,
            workspaceMemberId: 'mem_team',
            role: 'member' as const,
            lifecycleState: 'active' as const,
            effectiveWriteAccess: teamWriteAccess,
            isDefault: false,
          }]
        : []),
    ],
  };
}

describe('OPEND-7960 workspace switcher & single-project move entry points', () => {
  it('marks cloud session contexts as browser_oidc and exposes workspace switcher & move actions', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/api/design/session')) {
        return new Response(JSON.stringify(makeDualSessionResponse('ws_personal', true, 'writable')), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response('{}', { status: 404 });
    });
    vi.stubGlobal('fetch', fetchMock);

    let capturedContext: WorkspaceCollabContext | null = null;
    function SessionProbe() {
      const { runtime } = useCloudWorkspaceSession();
      useEffect(() => {
        capturedContext = runtime?.context ?? null;
      }, [runtime]);
      return null;
    }

    mount(<SessionProbe />);
    await flushUi();

    expect(capturedContext).not.toBeNull();
    expect(isBrowserWorkspace(capturedContext)).toBe(true);
    expect(capturedContext!.workspaceId).toBe('ws_personal');
    expect(capturedContext!.workspaceMemberId).toBe('mem_personal');

    // Workspace switcher renders Personal and switches cleanly.
    const selectSpy = vi.fn(async () => {});
    const { container: switcherContainer } = mount(
      <OpenDesignLocaleProvider locale="zh-CN">
        <CloudWorkspaceSwitcher context={capturedContext!} select={selectSpy} disabled={false} />
      </OpenDesignLocaleProvider>,
    );
    await flushUi();
    const trigger = switcherContainer.querySelector('button');
    expect(trigger).not.toBeNull();
    expect(trigger?.disabled).toBe(false);

    // Project card actions include "移动到团队空间" when oidc is true and exclude read_only workspaces from targets.
    const summary: DesignProjectSummary = {
      projectId: 'proj_1',
      workspaceId: 'ws_personal',
      title: 'Landing Draft',
      visibility: 'private',
      projectMode: 'editable',
      headRevision: '1',
      currentVersionId: 'ver_1',
      entryFile: 'index.html',
      ownerMemberId: 'mem_personal',
      isOwner: true,
      isImported: false,
      capabilities: {
        canWrite: true,
        canComment: true,
        canFork: true,
        canRestoreVersion: true,
        canExport: true,
        canPublish: true,
        canStopShare: true,
        canManageProject: true,
      },
    };
    const fakeClient = {
      workspaceId: 'ws_personal',
      workspaceMemberId: 'mem_personal',
      renameProject: vi.fn(),
      moveProject: vi.fn(),
      trashProject: vi.fn(),
      deleteImportedCloudProject: vi.fn(),
    } as unknown as DesignCloudClient;

    // Make team workspace read_only in directory response to confirm move filters out read_only targets.
    fetchMock.mockImplementation(async () =>
      new Response(JSON.stringify(makeDualSessionResponse('ws_personal', true, 'read_only')), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    const { container: actionsContainer } = mount(
      <OpenDesignLocaleProvider locale="zh-CN">
        <CloudProjectActions
          client={fakeClient}
          project={summary}
          workspaceId="ws_personal"
          workspaceType="personal"
          oidc={isBrowserWorkspace(capturedContext)}
          onChanged={() => {}}
        />
      </OpenDesignLocaleProvider>,
    );
    await flushUi();
    const menuTrigger = actionsContainer.querySelector('button');
    expect(menuTrigger).not.toBeNull();
    await act(async () => {
      menuTrigger!.click();
    });
    await flushUi();

    const menuItems = [...document.body.querySelectorAll('[role="menuitem"]')];
    const moveItem = menuItems.find(el => el.textContent?.includes('移动到团队空间'));
    expect(moveItem).toBeDefined();
    await act(async () => {
      (moveItem as HTMLElement).click();
    });
    await flushUi();

    // Since Design Team is read_only, it must NOT be offered as an eligible move target.
    const options = [...document.body.querySelectorAll('option')];
    expect(options.some(opt => opt.value === 'ws_team')).toBe(false);
  });

  it('excludes unknown-write workspaces from both move targets and multi-workspace fork dialog', async () => {
    const forkProject = vi.fn().mockResolvedValue({});
    const fakeClient = {
      workspaceId: 'ws_personal',
      workspaceMemberId: 'mem_personal',
      renameProject: vi.fn(),
      moveProject: vi.fn(),
      forkProject,
      trashProject: vi.fn(),
      deleteImportedCloudProject: vi.fn(),
    } as unknown as DesignCloudClient;
    const summary: DesignProjectSummary = {
      projectId: 'proj_unknown_ws',
      title: 'Unknown Access Project',
      visibility: 'private',
      projectMode: 'editable',
      isOwner: true,
      updatedAt: '2026-06-01T00:00:00Z',
      capabilities: {
        canWrite: true,
        canComment: true,
        canFork: true,
        canRestoreVersion: true,
        canExport: true,
        canPublish: true,
        canStopShare: true,
        canManageProject: true,
      },
    };

    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(JSON.stringify(makeDualSessionResponse('ws_personal', true, 'unknown')), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      ),
    );

    const { container: actionsContainer } = mount(
      <OpenDesignLocaleProvider locale="zh-CN">
        <CloudProjectActions
          client={fakeClient}
          project={summary}
          workspaceId="ws_personal"
          workspaceType="personal"
          oidc
          onChanged={() => {}}
        />
      </OpenDesignLocaleProvider>,
    );
    await flushUi();

    // 1. Move dialog must exclude the unknown-write team workspace.
    await act(async () => {
      actionsContainer.querySelector('button')!.click();
    });
    await flushUi();
    const moveItem = [...document.body.querySelectorAll('[role="menuitem"]')].find(el => el.textContent?.includes('移动到团队空间'));
    expect(moveItem).toBeDefined();
    await act(async () => {
      (moveItem as HTMLElement).click();
    });
    await flushUi();
    expect([...document.body.querySelectorAll('option')].some(opt => opt.value === 'ws_team')).toBe(false);

    // Close move dialog, then trigger Fork: since only 1 workspace is truly writable, it forks directly without opening the workspace picker dialog.
    const cancelBtn = [...document.body.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find(el => el.textContent?.includes('取消'));
    await act(async () => {
      cancelBtn!.click();
    });
    await flushUi();

    await act(async () => {
      actionsContainer.querySelector('button')!.click();
    });
    await flushUi();
    const forkItem = [...document.body.querySelectorAll('[role="menuitem"]')].find(el => el.textContent?.includes('复制到空间'));
    expect(forkItem).toBeDefined();
    await act(async () => {
      (forkItem as HTMLElement).click();
    });
    await flushUi();

    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
    expect(forkProject).toHaveBeenCalledTimes(1);
    expect(forkProject).toHaveBeenCalledWith('proj_unknown_ws', expect.not.objectContaining({ destinationWorkspaceId: 'ws_team' }));
  });
});

describe('OPEND-7962 frontend revoked-workspace draft hold & recovery', () => {
  it('holds the current revoked workspace when a draft is dirty and switches cleanly when clean', async () => {
    let phase: 'team' | 'recovered' = 'team';
    let dirty = true;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        new Response(
          JSON.stringify(
            phase === 'team'
              ? makeDualSessionResponse('ws_team', true)
              : makeDualSessionResponse('ws_personal', false),
          ),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      ),
    );

    let latest: ReturnType<typeof useCloudWorkspaceSession> | undefined;
    function HookHost() {
      const value = useCloudWorkspaceSession({ shouldHoldRevokedWorkspace: () => dirty });
      latest = value;
      return null;
    }

    mount(<HookHost />);
    await flushUi();
    expect(latest?.runtime?.context?.workspaceId).toBe('ws_team');
    expect(latest?.workspaceRevoked).toBe(false);

    // Server recovers session to Personal while editor holds unsaved draft -> keep context, set workspaceRevoked=true.
    phase = 'recovered';
    await act(async () => {
      await latest!.refresh();
    });
    expect(latest?.runtime?.context?.workspaceId).toBe('ws_team');
    expect(latest?.workspaceRevoked).toBe(true);

    // Once draft is discarded, refreshing transitions cleanly to Personal and clears workspaceRevoked.
    dirty = false;
    await act(async () => {
      await latest!.refresh();
    });
    expect(latest?.runtime?.context?.workspaceId).toBe('ws_personal');
    expect(latest?.workspaceRevoked).toBe(false);
  });
});

describe('OPEND-7963 automatic comment sync without losing local draft', () => {
  it('propagates openCommentCount through controller polling and syncs CloudCommentStream while keeping drafts intact', async () => {
    const baseCapabilities = {
      canWrite: true,
      canComment: true,
      canFork: true,
      canRestoreVersion: true,
      canExport: true,
      canPublish: true,
      canStopShare: true,
      canManageProject: true,
    };
    const projectDetail: DesignProjectDetail = {
      projectId: 'proj_sync_1',
      workspaceId: 'ws_team',
      title: 'Team Sync Project',
      visibility: 'team',
      projectMode: 'editable',
      headRevision: '1',
      currentVersionId: 'ver_1',
      entryFile: 'index.html',
      ownerMemberId: 'mem_a',
      isOwner: false,
      isImported: false,
      capabilities: baseCapabilities,
      files: [{ path: 'index.html', sizeBytes: 20, contentType: 'text/html', sha256: 'abc' }],
    };

    let remoteCommentCount = 0;
    const remoteComments: DesignCommentRecord[] = [];
    const listComments = vi.fn(async () => [...remoteComments]);

    const mockClient = {
      workspaceId: 'ws_team',
      workspaceMemberId: 'mem_b',
      getProject: vi.fn(async () => projectDetail),
      getProjectState: vi.fn(async (): Promise<DesignProjectState> => ({
        projectId: 'proj_sync_1',
        headRevision: '1',
        currentVersionId: 'ver_1',
        projectMode: 'editable',
        openCommentCount: remoteCommentCount,
        activeViewers: [],
        capabilities: baseCapabilities,
      })),
      listComments,
      createComment: vi.fn(),
      updateComment: vi.fn(),
      deleteComment: vi.fn(),
      batchUpdateCommentStatus: vi.fn(),
      buildCommentPreviewUrl: () => '',
    } as unknown as DesignCloudClient;

    // 1. Controller tracks openCommentCount changes during polling even if headRevision stays 1.
    const observedCounts: Array<number | undefined> = [];
    const controller = createDesignCloudProjectController({
      client: mockClient,
      projectId: 'proj_sync_1',
      onStateChange: next => {
        observedCounts.push(next.openCommentCount);
      },
    });
    await controller.initialize();
    expect(controller.getState().openCommentCount).toBe(0);

    remoteCommentCount = 1;
    await controller.pollNow();
    expect(controller.getState().openCommentCount).toBe(1);
    expect(observedCounts).toContain(1);
    controller.dispose();

    // 2. useCloudComments + CloudCommentStream auto-refresh on openCommentCount change without clearing unsaved draft.
    function CommentSyncHarness(props: { scope: CloudCommentScope }) {
      const comments = useCloudComments(props.scope);
      return (
        <OpenDesignLocaleProvider locale="zh-CN">
          <CloudCommentStream
            comments={comments}
            workspaceId="ws_team"
            projectId="proj_sync_1"
            headRevision="1"
            canWrite
          />
        </OpenDesignLocaleProvider>
      );
    }

    const baseScope: CloudCommentScope = {
      client: mockClient,
      projectId: 'proj_sync_1',
      canComment: true,
      authorityKey: 'k1',
      syncRevision: '1',
      openCommentCount: 0,
      liveSync: true,
      liveSyncIntervalMs: 60_000,
    };
    const { root, container } = mount(<CommentSyncHarness scope={baseScope} />);
    await flushUi();
    expect(listComments).toHaveBeenCalledTimes(1);

    // Member B starts typing a local unsaved comment draft.
    const textarea = container.querySelector('textarea') as HTMLTextAreaElement;
    expect(textarea).not.toBeNull();
    act(() => {
      setTextareaValue(textarea, 'B is still drafting feedback...');
    });
    expect(textarea.value).toBe('B is still drafting feedback...');

    // Member A posts a comment remotely; poll reports openCommentCount=1.
    remoteComments.push({
      commentId: 'cmt_from_a',
      projectId: 'proj_sync_1',
      authorMemberId: 'mem_a',
      authorDisplayName: 'Author A',
      body: 'SYNC-09 feedback from A',
      status: 'open',
      createdAt: '2026-12-19T12:00:00.000Z',
      updatedAt: '2026-12-19T12:00:00.000Z',
      canManage: false,
    });
    act(() => {
      root.render(<CommentSyncHarness scope={{ ...baseScope, openCommentCount: 1 }} />);
    });
    await flushUi();

    expect(listComments).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain('SYNC-09 feedback from A');
    // Local composer draft MUST be preserved untouched.
    expect((container.querySelector('textarea') as HTMLTextAreaElement).value).toBe('B is still drafting feedback...');
  });
});

describe('OPEND-7964 PresenceBar zh-CN localization & complete i18n keys', () => {
  it('renders readable Chinese activity descriptions and accessible labels with no raw collabPresence keys', async () => {
    const members = [
      { memberId: 'mem_a', name: 'Author A', role: 'owner' as const, filePath: 'index.html' },
      { memberId: 'mem_b', name: 'Member B', role: 'member' as const, filePath: 'index.html' },
      { memberId: 'mem_c', name: 'Member C', role: 'member' as const },
    ];
    const { container } = mount(
      <OpenDesignLocaleProvider locale="zh-CN">
        <PresenceBar members={members} selfMemberId="mem_a" />
      </OpenDesignLocaleProvider>,
    );
    await flushUi();

    const group = container.querySelector('[role="group"]');
    const button = container.querySelector('button');
    expect(group?.getAttribute('aria-label')).toBe('3 位协作者在线（含你）');
    expect(button?.getAttribute('aria-label')).toBe('3 位协作者在线（含你）');
    expect(button?.getAttribute('aria-label')).not.toContain('collabPresence.');

    await act(async () => {
      button!.click();
    });
    await flushUi();

    const dialog = container.querySelector('[role="dialog"]');
    expect(dialog).not.toBeNull();
    const text = dialog!.textContent ?? '';
    expect(text).toContain('你正在查看 index.html');
    expect(text).toContain('正在查看 index.html');
    expect(text).toContain('正在查看此项目');
    expect(text).not.toContain('collabPresence.');
  });

  it('defines all collabPresence and fileViewer copy keys across all 19 supported locales', () => {
    const requiredKeys = [
      'collabPresence.ariaOne',
      'collabPresence.aria',
      'collabPresence.ariaWithSelfOne',
      'collabPresence.ariaWithSelf',
      'collabPresence.viewingFileSelf',
      'collabPresence.viewingFileOther',
      'collabPresence.viewingProjectSelf',
      'collabPresence.viewingProjectOther',
      'fileViewer.copy',
      'fileViewer.copied',
    ];
    const locales = Object.keys(OPEN_DESIGN_MESSAGES);
    expect(locales.length).toBe(19);
    for (const locale of locales) {
      const table = OPEN_DESIGN_MESSAGES[locale as keyof typeof OPEN_DESIGN_MESSAGES];
      for (const key of requiredKeys) {
        expect(table[key], `Missing ${key} in ${locale}`).toBeTruthy();
        expect(table[key]).not.toBe(key);
      }
    }
  });
});

describe('OPEND-7910 last visible element delete guard in visual edit mode', () => {
  it('allows deleting earlier elements but blocks deleting the last visible element in flat or nested markup', () => {
    const startHtml = [
      '<!DOCTYPE html><html><head><title>Guard</title></head><body>',
      '<h1 id="title">Hello</h1>',
      '<a id="link" href="https://example.com">Test Link</a>',
      '<img id="hero" src="assets/a.png" alt="Hero">',
      '<script>console.log("ignored")</script>',
      '<style>.x { color: red; }</style>',
      '<div hidden>hidden node</div>',
      '<div data-od-visual-outline="1"></div>',
      '</body></html>',
    ].join('');

    const step1 = applyVisualPatchToHtml(startHtml, '#title', { delete: true }, 'title');
    expect(step1.applied).toBe(true);
    expect(step1.html).not.toContain('id="title"');

    const step2 = applyVisualPatchToHtml(step1.html, '#hero', { delete: true }, 'hero');
    expect(step2.applied).toBe(true);
    expect(step2.html).not.toContain('id="hero"');

    // Only #link remains visible (ignoring script/style/hidden/outline) -> delete MUST be blocked.
    const doc = new DOMParser().parseFromString(step2.html, 'text/html');
    const lastLink = doc.querySelector('#link')!;
    expect(canDeleteVisualElement(lastLink, doc)).toBe(false);
    expect(describeVisualElement(lastLink, doc)?.canDelete).toBe(false);

    const step3 = applyVisualPatchToHtml(step2.html, '#link', { delete: true }, 'link');
    expect(step3.applied).toBe(false);
    expect(step3.html).toBe(step2.html);

    // Single content element inside nested empty wrappers is also protected.
    const nestedHtml = '<!DOCTYPE html><html><body><main id="m"><section><h1 id="only">Only</h1></section></main></body></html>';
    expect(applyVisualPatchToHtml(nestedHtml, '#only', { delete: true }, 'only').applied).toBe(false);
    expect(applyVisualPatchToHtml(nestedHtml, '#m', { delete: true }, 'm').applied).toBe(false);

    // Removing a child inside a wrapper that keeps sibling text remains allowed.
    const mixedHtml = '<!DOCTYPE html><html><body><main>Keep text <span id="drop">gone</span></main></body></html>';
    const mixedRes = applyVisualPatchToHtml(mixedHtml, '#drop', { delete: true }, 'drop');
    expect(mixedRes.applied).toBe(true);
    expect(mixedRes.html).not.toContain('id="drop"');
  });

  it('disables the delete button and displays a clear Chinese floor-guard notice for the last element', async () => {
    const doc = new DOMParser().parseFromString('<html><body><h1 id="sole">Sole Heading</h1></body></html>', 'text/html');
    const selected = describeVisualElement(doc.querySelector('#sole')!, doc)!;
    expect(selected.canDelete).toBe(false);

    const onApplyPatch = vi.fn();
    const { container } = mount(
      <OpenDesignLocaleProvider locale="zh-CN">
        <CloudVisualEditPanel
          selected={selected}
          syncVersion={1}
          writable
          dirty={false}
          canUndo={false}
          canRedo={false}
          saving={false}
          conflict={false}
          busy={false}
          onApplyPatch={onApplyPatch}
          onSelectAncestor={() => {}}
          onUploadImage={async () => null}
          onUndo={() => {}}
          onRedo={() => {}}
          onSave={() => {}}
          onDiscard={() => {}}
        />
      </OpenDesignLocaleProvider>,
    );
    await flushUi();

    const deleteBtn = container.querySelector('[data-testid="cloud-visual-delete-button"]') as HTMLButtonElement | null;
    expect(deleteBtn).not.toBeNull();
    expect(deleteBtn?.disabled).toBe(true);
    await act(async () => {
      deleteBtn?.click();
    });
    expect(onApplyPatch).not.toHaveBeenCalled();

    const notice = container.querySelector('[data-testid="cloud-visual-last-element-notice"]');
    expect(notice?.textContent).toContain('无法删除最后一个元素');
  });
});

describe('OPEND-7722 invite teammates & members console handoff in dual-service mode', () => {
  it('formats workspaceSettingsUrl with /settings?workspaceId=... and calls /api/design/workspace/members/console', async () => {
    const requests: Array<{ url: string; headers: HeadersInit | undefined }> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      requests.push({ url, headers: init?.headers });
      if (url.includes('/api/design/session')) {
        return new Response(JSON.stringify(makeDualSessionResponse('ws_personal', true, 'writable')), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/api/design/workspace/members/console')) {
        return new Response(
          JSON.stringify({ url: 'https://open-design.ai/cloud/team?workspaceId=ws_personal&invite=auto' }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('{}', { status: 404 });
    });
    vi.stubGlobal('fetch', fetchMock);

    let capturedContext: WorkspaceCollabContext | null = null;
    function Probe() {
      const { runtime } = useCloudWorkspaceSession();
      useEffect(() => {
        capturedContext = runtime?.context ?? null;
      }, [runtime]);
      return null;
    }

    mount(<Probe />);
    await flushUi();

    expect(capturedContext?.workspaceSettingsUrl).toBe('https://open-design.ai/cloud/settings?workspaceId=ws_personal');
    expect(teamConsoleUrl(capturedContext?.workspaceSettingsUrl, 'create-team')).toBe('https://open-design.ai/cloud/create-team');
    expect(canOpenBrowserConsole(capturedContext!, 'invite')).toBe(true);

    const assignSpy = vi.fn();
    const originalLocation = window.location;
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { ...originalLocation, assign: assignSpy },
    });
    try {
      const opened = await openBrowserMembersConsole(capturedContext!, 'invite');
      expect(opened).toBe(true);
      const consoleReq = requests.find(r => r.url.includes('/api/design/workspace/members/console'));
      expect(consoleReq).toBeDefined();
      expect(assignSpy).toHaveBeenCalledWith(
        'https://open-design.ai/cloud/team?workspaceId=ws_personal&invite=auto&workspaceScope=invite',
      );
    } finally {
      Object.defineProperty(window, 'location', { configurable: true, value: originalLocation });
    }
  });

  it('hides the read-only workspace banner for guest/unauthenticated contexts while keeping it for authenticated read-only and billing-frozen workspaces', () => {
    const guestContext: WorkspaceCollabContext = {
      workspaceId: 'guest',
      workspaceName: 'OpenDesign',
      workspaceType: 'personal',
      workspaceMemberId: '',
      role: 'member',
      memberStatus: 'active',
      lifecycleState: 'active',
      effectiveWriteAccess: 'read_only',
      permissions: { canShareProjects: false, canWriteSyncedFiles: false },
    };
    expect(workspaceReadOnlyState(guestContext)).toMatchObject({
      readOnly: true,
      showBanner: false,
      billingFrozen: false,
      billingUrl: undefined,
    });

    const authedReadOnly: WorkspaceCollabContext = {
      workspaceId: 'ws_team_ro',
      workspaceName: 'Acme Design',
      workspaceType: 'team',
      workspaceMemberId: 'mem_1',
      role: 'member',
      memberStatus: 'active',
      lifecycleState: 'active',
      effectiveWriteAccess: 'read_only',
      permissions: { canShareProjects: false, canWriteSyncedFiles: false },
    };
    expect(workspaceReadOnlyState(authedReadOnly, { authenticated: false }).showBanner).toBe(false);
    expect(workspaceReadOnlyState(authedReadOnly, { authenticated: true })).toMatchObject({
      readOnly: true,
      showBanner: true,
      billingFrozen: false,
    });

    const authedFrozenOwner: WorkspaceCollabContext = {
      ...authedReadOnly,
      role: 'owner',
      billingState: 'locked',
      workspaceSettingsUrl: 'https://open-design.ai/cloud/settings?workspaceId=ws_team_ro',
      permissions: { canShareProjects: false, canWriteSyncedFiles: false, canManageBilling: true },
    };
    expect(workspaceReadOnlyState(authedFrozenOwner, { authenticated: true })).toMatchObject({
      readOnly: true,
      showBanner: true,
      billingFrozen: true,
      canManageBilling: true,
      billingUrl: 'https://open-design.ai/cloud/settings?workspaceId=ws_team_ro',
    });
  });
});

describe('Team workspace private visibility label clarity', () => {
  it('renders 仅自己可见 / Only me instead of ambiguous 私有 / Private in team workspace controls and move hint', async () => {
    expect(cloudLabels['zh-CN'][1]).toBe('仅自己可见');
    expect(cloudLabels['zh-TW'][1]).toBe('僅自己可見');
    expect(cloudLabels.en[1]).toBe('Only me');
    expect(projectMoveCopy('zh-CN').moveHint).toContain('仅自己可见');
    expect(projectMoveCopy('zh-TW').moveHint).toContain('僅自己可見');
    expect(projectMoveCopy('en').moveHint).toContain('visible only to you');

    const fakeProject: DesignProjectDetail = {
      projectId: 'proj_team_priv',
      workspaceId: 'ws_team',
      title: 'Vellum Landing',
      visibility: 'private',
      projectMode: 'editable',
      headRevision: '1',
      currentVersionId: 'ver_1',
      entryFile: 'index.html',
      ownerMemberId: 'mem_owner',
      isOwner: true,
      isImported: false,
      mcpEnabled: false,
      capabilities: {
        canWrite: true,
        canComment: true,
        canFork: true,
        canRestoreVersion: true,
        canExport: true,
        canPublish: true,
        canStopShare: true,
        canManageProject: true,
      },
    };
    const fakeClient = {
      workspaceId: 'ws_team',
      workspaceMemberId: 'mem_owner',
      updateProjectVisibility: vi.fn(),
      buildExportUrl: () => '/export',
    } as unknown as DesignCloudClient;
    const fakeComments = {
      comments: [],
      pending: false,
      canComment: true,
      reload: vi.fn(),
      save: vi.fn(),
      resolve: vi.fn(),
      remove: vi.fn(),
    } as unknown as ReturnType<typeof useCloudComments>;

    const { container: zhContainer } = mount(
      <OpenDesignLocaleProvider locale="zh-CN">
        <CollabCloudProjectActions
          client={fakeClient}
          project={fakeProject}
          workspaceType="team"
          header
          comments={fakeComments}
        />
      </OpenDesignLocaleProvider>,
    );
    await flushUi();
    const zhSwitch = zhContainer.querySelector('button[role="switch"]');
    expect(zhSwitch?.textContent).toContain('仅自己可见');
    expect(zhSwitch?.textContent).not.toContain('私有');

    const { container: enContainer } = mount(
      <OpenDesignLocaleProvider locale="en">
        <CollabCloudProjectActions
          client={fakeClient}
          project={fakeProject}
          workspaceType="team"
          header
          comments={fakeComments}
        />
      </OpenDesignLocaleProvider>,
    );
    await flushUi();
    const enSwitch = enContainer.querySelector('button[role="switch"]');
    expect(enSwitch?.textContent).toContain('Only me');
  });
});

describe('OPEND-8341 Embedded CloudStudio responsive toolbar compaction', () => {
  it('compacts visibility label below 880px and folds Speaker Notes & Export into More menu below 740px', async () => {
    let observedWidth = 960;
    const resizeCallbacks: Array<() => void> = [];
    vi.stubGlobal('ResizeObserver', class FakeResizeObserver {
      private cb: () => void;
      constructor(cb: () => void) { this.cb = cb; }
      observe() { resizeCallbacks.push(this.cb); }
      disconnect() {}
    });

    const rectSpy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.tagName === 'HEADER') {
        return {
          width: observedWidth, height: 40, top: 0, left: 0, right: observedWidth, bottom: 40, x: 0, y: 0,
          toJSON: () => ({}),
        } as DOMRect;
      }
      return { width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
    });

    const toggleSpy = vi.fn();
    const fakeProject: DesignProjectDetail = {
      projectId: 'proj_embed_narrow',
      workspaceId: 'ws_team',
      title: 'Narrow Toolbar Test',
      visibility: 'team',
      projectMode: 'editable',
      headRevision: '1',
      currentVersionId: 'ver_1',
      entryFile: 'index.html',
      filesManifest: [{ path: 'index.html', sizeBytes: 120, contentType: 'text/html' }],
      ownerMemberId: 'mem_owner',
      isOwner: true,
      isImported: false,
      mcpEnabled: false,
      capabilities: {
        canWrite: true,
        canComment: true,
        canFork: true,
        canRestoreVersion: true,
        canExport: true,
        canPublish: true,
        canStopShare: true,
        canManageProject: true,
      },
    };
    const fakeClient = {
      workspaceId: 'ws_team',
      workspaceMemberId: 'mem_owner',
      updateProjectVisibility: vi.fn(),
      forkProject: vi.fn(),
      buildExportUrl: () => '/export',
    } as unknown as DesignCloudClient;
    const fakeComments = {
      comments: [],
      pending: false,
      canComment: true,
      reload: vi.fn(),
      save: vi.fn(),
      resolve: vi.fn(),
      remove: vi.fn(),
    } as unknown as ReturnType<typeof useCloudComments>;

    try {
      const { container } = mount(
        <OpenDesignLocaleProvider locale="zh-CN">
          <CloudStudio
            embedded
            companion
            theme="dark"
            cloud={{
              client: fakeClient,
              project: fakeProject,
              workspaceType: 'team',
              onForkSuccess: vi.fn(),
            }}
            state={{
              project: fakeProject,
              activeViewers: [
                { memberId: 'mem_owner', displayName: 'Elian Yang', role: 'owner' },
                { memberId: 'mem_qa1', displayName: 'qa1', role: 'member' },
              ],
              hasUnsavedChanges: false,
              accessDenied: false,
            } as unknown as DesignProjectState}
            comments={fakeComments}
            source={false}
            onSourceChange={vi.fn()}
            onReload={vi.fn()}
            onFilesOpenChange={vi.fn()}
            onToggleFullscreen={vi.fn()}
            onSelectFile={vi.fn()}
            manifest={fakeProject.filesManifest}
            path="index.html"
            toggle={toggleSpy}
            annotate={false}
            onAnnotate={vi.fn()}
            dirty={false}
            pending={false}
            revoked={false}
            historical={false}
            notices={null}
          >
            <div>canvas</div>
          </CloudStudio>
        </OpenDesignLocaleProvider>,
      );
      await flushUi();

      // Wide embedded pane (960px): full labels & inline Speaker Notes + Export
      const header = container.querySelector('header');
      expect(header?.getAttribute('data-compact')).toBeNull();
      expect(header?.getAttribute('data-tight')).toBeNull();
      expect(container.querySelector('button[role="switch"]')?.textContent).toContain('团队');
      expect(container.querySelector('[data-testid="cloud-speaker-notes-toggle"]')).not.toBeNull();
      expect(container.querySelector('button[aria-label="导出"]')).not.toBeNull();

      // Standard laptop split pane (780px): compact visibility icon-only, Speaker Notes & Export stay inline
      observedWidth = 780;
      await act(async () => {
        for (const cb of resizeCallbacks) cb();
      });
      await flushUi();
      expect(header?.getAttribute('data-compact')).toBe('true');
      expect(header?.getAttribute('data-tight')).toBeNull();
      expect(container.querySelector('button[role="switch"]')?.textContent?.trim()).toBe('');
      expect(container.querySelector('[data-testid="cloud-speaker-notes-toggle"]')).not.toBeNull();

      // Tight split pane (640px): Speaker Notes & Export fold into More dropdown
      observedWidth = 640;
      await act(async () => {
        for (const cb of resizeCallbacks) cb();
      });
      await flushUi();
      expect(header?.getAttribute('data-compact')).toBe('true');
      expect(header?.getAttribute('data-tight')).toBe('true');
      expect(container.querySelector('[data-testid="cloud-speaker-notes-toggle"]')).toBeNull();
      expect(container.querySelector('button[aria-label="导出"]')).toBeNull();
      expect(container.querySelector('button[aria-label="更多操作"]')).not.toBeNull();
    } finally {
      rectSpy.mockRestore();
    }
  });
});

describe('OPEND-8241 Design controller save failure scoping against stale retries and edits', () => {
  it('clears lastSaveFailure on continued editing, in-flight retry, and explicit discard while emitting Lens failure telemetry', async () => {
    const track = vi.fn();
    const previousHost = workbenchHost();
    installWorkbenchHost({
      apiPrefix: '',
      fetch: globalThis.fetch.bind(globalThis),
      track,
    } as unknown as WorkbenchHost);
    const capabilities = {
      canWrite: true, canComment: true, canFork: true, canRestoreVersion: true,
      canExport: true, canPublish: true, canStopShare: true, canManageProject: true,
    };
    const detail: DesignProjectDetail = {
      projectId: 'proj_save_1',
      workspaceId: 'ws_team',
      title: 'Save Scoping Project',
      visibility: 'team',
      projectMode: 'editable',
      headRevision: '1',
      currentVersionId: 'ver_1',
      entryFile: 'index.html',
      ownerMemberId: 'mem_a',
      isOwner: true,
      isImported: false,
      capabilities,
      files: [{ path: 'index.html', sizeBytes: 10, contentType: 'text/html', sha256: 'abc' }],
    };
    let rejectRetry!: (error: unknown) => void;
    const saveSnapshot = vi.fn()
      .mockRejectedValueOnce(new DesignCloudApiError(503, 'UPSTREAM_DOWN', 'Service unavailable', true, false))
      .mockImplementationOnce(() => new Promise((_, reject) => { rejectRetry = reject; }));
    const mockClient = {
      workspaceId: 'ws_team',
      workspaceMemberId: 'mem_a',
      getProject: vi.fn(async () => detail),
      getProjectState: vi.fn(async (): Promise<DesignProjectState> => ({
        projectId: 'proj_save_1', headRevision: '1', currentVersionId: 'ver_1',
        projectMode: 'editable', activeViewers: [], capabilities,
      })),
      saveSnapshot,
    } as unknown as DesignCloudClient;
    const controller = createDesignCloudProjectController({ client: mockClient, projectId: 'proj_save_1' });
    try {
      await controller.initialize();
      controller.setDirty(true);
      await expect(controller.saveSnapshot({ source: 'visual', summary: 'edit 1', puts: [] })).rejects.toThrow();
      expect(track).toHaveBeenCalledWith('editor_save_failed', expect.objectContaining({
        studio: 'design', save_mode: 'visual', status_code: 503, error_code: 'SERVER_ERROR', unsaved_changes_lost: false,
      }));
      expect(controller.getLastSaveFailure()).toEqual({ saveMode: 'visual', statusCode: 503, errorCode: 'SERVER_ERROR' });

      // Continuing to edit supersedes the prior failed draft version.
      controller.setDirty(true);
      expect(controller.getLastSaveFailure()).toBeNull();

      // An in-flight retry must not expose a stale failure until it actually fails.
      const pendingRetry = controller.saveSnapshot({ source: 'visual', summary: 'edit 2', puts: [] });
      expect(controller.mutating).toBe(true);
      expect(controller.getLastSaveFailure()).toBeNull();
      rejectRetry(new DesignCloudApiError(502, 'BAD_GATEWAY', 'Bad gateway', true, false));
      await expect(pendingRetry).rejects.toThrow();
      expect(controller.getLastSaveFailure()).toEqual({ saveMode: 'visual', statusCode: 502, errorCode: 'SERVER_ERROR' });

      // Explicit discard clears the failure cleanly.
      controller.setDirty(false);
      expect(controller.getLastSaveFailure()).toBeNull();
    } finally {
      controller.dispose();
      installWorkbenchHost(previousHost as unknown as WorkbenchHost);
    }
  });
});
