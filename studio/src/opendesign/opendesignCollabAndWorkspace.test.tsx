// @vitest-environment happy-dom
import { act, useEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PresenceBar } from '../../../packages/opendesign-studio/src/collab/PresenceBar';
import { isBrowserWorkspace } from '../../../packages/opendesign-studio/src/collab/workspace-identity';
import { CloudCommentStream } from '../../../packages/opendesign-studio/src/comments/CloudCommentStream';
import { useCloudComments, type CloudCommentScope } from '../../../packages/opendesign-studio/src/comments/useCloudComments';
import { CloudProjectActions } from '../../../packages/opendesign-studio/src/components/cloud/CloudProjectActions';
import { CloudWorkspaceSwitcher } from '../../../packages/opendesign-studio/src/components/cloud/CloudWorkspaceSwitcher';
import { useCloudWorkspaceSession } from '../../../packages/opendesign-studio/src/components/cloud/useCloudWorkspaceSession';
import { OpenDesignLocaleProvider } from '../../../packages/opendesign-studio/src/i18n';
import { OPEN_DESIGN_MESSAGES } from '../../../packages/opendesign-studio/src/i18n/messages';
import type {
  DesignCloudClient,
  DesignCommentRecord,
  DesignProjectDetail,
  DesignProjectState,
  DesignProjectSummary,
} from '../../../packages/opendesign-studio/src/providers/design-cloud-client';
import { createDesignCloudProjectController } from '../../../packages/opendesign-studio/src/providers/design-cloud-controller';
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

function makeDualSessionResponse(activeWorkspaceId: string, includeTeam = true, teamWriteAccess: 'writable' | 'read_only' = 'writable') {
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
