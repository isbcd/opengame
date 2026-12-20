// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PersonalAgentStateSnapshot } from '../../../shared/personal-agent';
import { I18nProvider } from '../i18n/I18n';
import { AgentTasksProvider, useOptionalAgentTasks } from '../super-agent/AgentTasksContext';
import { ChannelSettings } from './ChannelSettings';
import { PersonalAgentPanel } from './PersonalAgentPanel';

let cleanup: (() => void) | null = null;
afterEach(() => {
  cleanup?.();
  cleanup = null;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function render(node: React.ReactElement) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => { root.render(<I18nProvider>{node}</I18nProvider>); });
  cleanup = () => {
    act(() => root.unmount());
    container.remove();
  };
  return container;
}

const baseState: PersonalAgentStateSnapshot = {
  profile: {
    name: 'Odi',
    activeWorkerChatId: 'chat-game-1',
    compactedDigest: null,
    updatedAt: '2026-12-19T12:00:00.000Z',
  },
  messages: [
    {
      id: 'm1',
      role: 'user',
      text: 'Check my tasks',
      source: { kind: 'channel', platform: 'feishu', channelName: 'Work Feishu' },
      createdAt: '2026-12-19T12:01:00.000Z',
    },
    {
      id: 'm2',
      role: 'assistant',
      title: 'Managed sessions',
      text: '#1 Retro Space Shooter (focused) — idle',
      source: { kind: 'channel', platform: 'feishu', channelName: 'Work Feishu' },
      toolCalls: [{ name: 'sessions_list', summary: '2 sessions', ok: true }],
      links: [{ label: 'Open session', url: 'https://studio.example.com/agent/chat-game-1', internalPath: '/agent/chat-game-1' }],
      createdAt: '2026-12-19T12:01:01.000Z',
    },
  ],
  memories: [
    {
      id: 'mem-1',
      scope: 'user_profile',
      key: 'tone',
      content: 'Concise Chinese',
      origin: 'auto',
      sourceLabel: 'Chat',
      updatedAt: '2026-12-19T12:00:00.000Z',
    },
  ],
  activities: [
    {
      id: 'act-1',
      kind: 'task',
      title: 'Retro Space Shooter',
      summary: 'Running in background…',
      status: 'in_progress',
      chatId: 'chat-game-1',
      createdAt: '2026-12-19T12:02:00.000Z',
      updatedAt: '2026-12-19T12:02:00.000Z',
    },
  ],
  schedules: [],
  briefs: [
    {
      id: 'brief-1',
      kind: 'creative_spark',
      title: 'Try a neon boss remix',
      body: 'Build a sharper boss pattern for Retro Space Shooter.',
      badge: 'Creative spark',
      timestampLabel: 'Picked for you',
      actionLabel: 'Start in Dialog',
      actionKind: 'chat_prompt',
      actionPrompt: 'Design a neon boss remix',
      feedback: null,
    },
  ],
  memoryDigest: 'You prefer concise Chinese replies and are focused on Retro Space Shooter.',
  workspaceSummary: {
    activeSessions: 1,
    runningSessions: 0,
    totalArtifacts: 1,
    pendingApprovals: 0,
    activeSchedules: 0,
    unreadProactiveCount: 0,
  },
  sessions: [
    {
      chatId: 'chat-game-1',
      title: 'Retro Space Shooter',
      state: 'idle',
      updatedAt: '2026-12-19T12:00:00.000Z',
      messageCount: 6,
      artifactCount: 1,
      pendingApprovalCount: 0,
      latestProjectKind: 'game',
      latestProjectId: 'proj-1',
    },
  ],
  limits: {
    userProfileMaxChars: 1500,
    workingMemoryMaxChars: 2500,
    userProfileUsedChars: 19,
    workingMemoryUsedChars: 0,
  },
};

const idleState: PersonalAgentStateSnapshot = { ...baseState, activities: [] };

describe('PersonalAgentPanel', () => {
  it.each([
    ['Iris', 'Odi'],
    ['Personal Agent', 'Odi'],
    ['Pip', 'Pip'],
  ])('shows the correct identity for a server profile named %s', async (name, expected) => {
    const profile = { ...idleState.profile, name };
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ ...idleState, profile })));
    const container = render(<PersonalAgentPanel />);
    await act(async () => {});
    const identity = container.querySelector<HTMLButtonElement>('.om-pa-identity-btn')!;
    expect(identity.querySelector('.om-pa-identity-title-row')?.textContent).toBe(expected);
    expect(container.querySelector('.om-pa-dot-orb')?.getAttribute('aria-label')).toBe(`Write to ${expected}`);
    await act(async () => { identity.click(); });
    expect(container.querySelector('.om-pa-drawer-name')?.textContent).toBe(expected);
    expect(container.querySelectorAll('.om-pa-sprig .om-pa-dew')).toHaveLength(2);
  });

  it('focuses the existing draft without sending and settles after greeting', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn(async () => Response.json(idleState));
    vi.stubGlobal('fetch', fetchMock);
    const container = render(<PersonalAgentPanel />);
    await act(async () => {});
    const avatar = container.querySelector<HTMLButtonElement>('button[aria-label="Write to Odi"]')!;
    expect(avatar.type).toBe('button');
    expect(avatar.querySelector('svg')?.getAttribute('aria-hidden')).toBe('true');
    expect(avatar.dataset.expression).toBe('idle');
    const input = container.querySelector('textarea')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, 'Draft');
      input.dispatchEvent(new Event('input', { bubbles: true }));
      avatar.focus();
      avatar.click();
    });
    expect(document.activeElement).toBe(input);
    expect(input.value).toBe('Draft');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(avatar.dataset.expression).toBe('happy');
    await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
    expect(avatar.dataset.expression).toBe('listening');
    await act(async () => { input.blur(); });
    expect(avatar.dataset.expression).toBe('idle');
  });

  it('distinguishes typing from focus and keeps the decorative portrait in sync', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(idleState)));
    const container = render(<PersonalAgentPanel />);
    await act(async () => {});
    await act(async () => { container.querySelector<HTMLButtonElement>('.om-pa-identity-btn')!.click(); });
    const portrait = container.querySelector<HTMLElement>('.om-pa-drawer-orb')!;
    const avatar = container.querySelector<HTMLElement>('.om-pa-dot-orb')!;
    const input = container.querySelector('textarea')!;
    expect(portrait.getAttribute('aria-hidden')).toBe('true');
    const sprig = avatar.querySelector('svg')!;
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(sprig.dataset.pose).toBe('peek');
    await act(async () => { input.focus(); });
    expect(avatar.dataset.expression).toBe('listening');
    expect(sprig.dataset.pose).toBe('still');
    for (const text of ['A', 'AB']) {
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, text);
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await act(async () => { await vi.advanceTimersByTimeAsync(600); });
      expect(avatar.dataset.expression).toBe('typing');
      expect(portrait.dataset.expression).toBe('typing');
    }
    expect(sprig.dataset.pose).toBe('read-right');
    await act(async () => { await vi.advanceTimersByTimeAsync(300); });
    expect(avatar.dataset.expression).toBe('listening');
    expect(sprig.dataset.pose).toBe('still');
    await act(async () => { input.blur(); });
    expect(portrait.dataset.expression).toBe('idle');
  });

  it.each([['completed', 'happy'], ['failed', 'concerned']] as const)(
    'reacts once when a polled background activity changes to %s', async (status, expression) => {
      vi.useFakeTimers();
      const activity = { ...baseState.activities[0], chatId: 'background' };
      vi.stubGlobal('fetch', vi.fn(async () => Response.json({ ...baseState, activities: [activity] })));
      const container = render(<PersonalAgentPanel />);
      await act(async () => {});
      const avatar = container.querySelector<HTMLButtonElement>('.om-pa-dot-orb')!;
      const poll = async () => act(async () => { await vi.advanceTimersByTimeAsync(6000); });
      expect(avatar.dataset.expression).toBe('working');
      activity.status = 'waiting';
      await poll();
      await act(async () => { avatar.click(); });
      expect(avatar.dataset.expression).toBe('waiting');
      expect(container.querySelector('.om-pa-identity-meta')?.textContent).toContain('Waiting');
      activity.status = status;
      await poll();
      expect(avatar.dataset.expression).toBe(expression);
      await poll();
      expect(avatar.dataset.expression).toBe('listening');
    },
  );

  it('keeps a background approval visible after a successful send and respects pause', async () => {
    vi.useFakeTimers();
    const otherSession = { ...baseState.sessions[0], chatId: 'other', pendingApprovalCount: 1 };
    const next = { ...baseState, profile: { ...baseState.profile, paused: false }, sessions: [...baseState.sessions, otherSession] };
    const fetchMock = vi.fn(async () => Response.json(next));
    vi.stubGlobal('fetch', fetchMock);
    const container = render(<PersonalAgentPanel />);
    await act(async () => {});
    const avatar = container.querySelector<HTMLButtonElement>('.om-pa-dot-orb')!;
    fetchMock.mockResolvedValueOnce(Response.json({ state: next, assistantMessage: next.messages[1] }));
    const input = container.querySelector('textarea')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, 'Check tasks');
      input.dispatchEvent(new Event('input', { bubbles: true }));
      container.querySelector<HTMLButtonElement>('button[aria-label="Send"]')!.click();
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(avatar.dataset.expression).toBe('waiting');
    expect(container.querySelector('.om-pa-identity-meta')?.textContent).toContain('Waiting for approval');
    next.profile.paused = true;
    await act(async () => { await vi.advanceTimersByTimeAsync(6000); });
    expect(avatar.dataset.expression).toBe('resting');
  });

  it('stops following the pointer when the motion preference changes', async () => {
    const motion = Object.assign(new EventTarget(), { matches: false });
    const original = window.matchMedia.bind(window);
    vi.spyOn(window, 'matchMedia').mockImplementation(query =>
      query.includes('reduced-motion') ? motion as MediaQueryList : original(query),
    );
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(idleState)));
    const container = render(<PersonalAgentPanel />);
    await act(async () => {});
    const avatar = container.querySelector<HTMLButtonElement>('.om-pa-dot-orb')!;
    const gaze = avatar.querySelector('.om-pa-gaze')!;
    vi.spyOn(avatar, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 72, 68));
    const move = () => avatar.dispatchEvent(new PointerEvent('pointermove', {
      bubbles: true, pointerType: 'mouse', clientX: 60, clientY: 42,
    }));
    move();
    expect(gaze.hasAttribute('transform')).toBe(true);
    await act(async () => {
      motion.matches = true;
      motion.dispatchEvent(new Event('change'));
    });
    expect(gaze.hasAttribute('transform')).toBe(false);
    move();
    expect(gaze.hasAttribute('transform')).toBe(false);
    await act(async () => { avatar.click(); });
    expect(document.activeElement).toBe(container.querySelector('textarea'));
  });

  it.each([
    ['running', 0, 'working', 'Running'],
    ['running', 1, 'waiting', 'Waiting for approval'],
    ['waiting', 0, 'waiting', 'Waiting'],
    ['failed', 0, 'concerned', 'Failed'],
  ] as const)('reflects a %s task with %i pending approvals', async (state, pendingApprovalCount, expression, label) => {
    const session = { ...baseState.sessions[0], state, pendingApprovalCount };
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ ...baseState, sessions: [session] })));
    const container = render(<PersonalAgentPanel />);
    await act(async () => {});
    const avatar = container.querySelector<HTMLButtonElement>('.om-pa-dot-orb')!;
    await act(async () => { avatar.click(); });
    expect(avatar.dataset.expression).toBe(expression);
    const status = container.querySelector('[role="status"]')!;
    expect(status.textContent).toContain(label);
    expect(status.textContent).toContain(session.title);
  });

  it('does not greet for history or repeated snapshots, and reacts to real turn outcomes', async () => {
    vi.useFakeTimers();
    const turn = Promise.withResolvers<Response>();
    const fetchMock = vi.fn(async () => Response.json(idleState));
    vi.stubGlobal('fetch', fetchMock);
    const container = render(<PersonalAgentPanel />);
    await act(async () => { await vi.advanceTimersByTimeAsync(8000); });
    const avatar = container.querySelector<HTMLElement>('.om-pa-dot-orb')!;
    expect(avatar.dataset.expression).toBe('idle');
    const textarea = container.querySelector('textarea')!;
    const sendTurn = () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(textarea, 'Check tasks');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
      container.querySelector<HTMLButtonElement>('button[aria-label="Send"]')!.click();
    };
    fetchMock.mockReturnValueOnce(turn.promise);
    await act(async () => { sendTurn(); });
    expect(avatar.dataset.expression).toBe('working');
    await act(async () => {
      turn.resolve(Response.json({ state: idleState, assistantMessage: idleState.messages[1] }));
    });
    expect(avatar.dataset.expression).toBe('happy');
    await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
    expect(avatar.dataset.expression).toBe('idle');
    fetchMock.mockResolvedValueOnce(Response.json({
      state: idleState, assistantMessage: { ...idleState.messages[1], toolCalls: [{ ok: false }] },
    }));
    await act(async () => { sendTurn(); });
    expect(avatar.dataset.expression).toBe('concerned');
    await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
    expect(avatar.dataset.expression).toBe('idle');
  });

  it.each([[401, 'resting'], [500, 'concerned']] as const)('does not show Ready on a %i response', async (status, expression) => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ error: 'Unavailable' }, { status })));
    const container = render(<PersonalAgentPanel />);
    await act(async () => {});
    expect(container.querySelector('[role="alert"]')).toBeTruthy();
    expect(container.querySelector('[role="status"]')?.textContent).not.toContain('Ready');
    expect(container.querySelector<HTMLElement>('.om-pa-dot-orb')?.dataset.expression).toBe(expression);
  });

  it('renders cross-channel thread, sends turns, manages sessions, and edits memory', async () => {
    let currentState: PersonalAgentStateSnapshot = structuredClone(baseState);
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/turns') && init?.method === 'POST') {
        const body = JSON.parse(String(init.body));
        const nextMsg = {
          id: 'm3',
          role: 'assistant' as const,
          title: 'Reply',
          text: `Handled: ${body.text}`,
          source: { kind: 'web' as const },
          toolCalls: [{ name: 'sessions_list', summary: '1 session', ok: true }],
          createdAt: new Date().toISOString(),
        };
        currentState = {
          ...currentState,
          messages: [...currentState.messages, nextMsg],
        };
        return new Response(JSON.stringify({ userMessage: nextMsg, assistantMessage: nextMsg, state: currentState }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/sessions/chat-game-1/action') && init?.method === 'POST') {
        currentState = {
          ...currentState,
          messages: [
            ...currentState.messages,
            {
              id: 'm4',
              role: 'event',
              title: 'Retro Space Shooter',
              text: 'Inspected session digest.',
              source: { kind: 'worker', workerChatId: 'chat-game-1' },
              createdAt: new Date().toISOString(),
            },
          ],
        };
        return new Response(JSON.stringify(currentState), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.endsWith('/memories') && init?.method === 'PUT') {
        const body = JSON.parse(String(init.body));
        currentState = {
          ...currentState,
          memories: [...currentState.memories, { id: 'mem-2', scope: body.scope, key: body.key, content: body.content, updatedAt: new Date().toISOString() }],
        };
        return new Response(JSON.stringify(currentState), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.endsWith('/memories/mem-1') && init?.method === 'DELETE') {
        currentState = {
          ...currentState,
          memories: currentState.memories.filter(m => m.id !== 'mem-1'),
        };
        return new Response(JSON.stringify(currentState), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.endsWith('/profile') && init?.method === 'PATCH') {
        const body = JSON.parse(String(init.body));
        currentState = {
          ...currentState,
          profile: { ...currentState.profile, ...body },
        };
        return new Response(JSON.stringify(currentState), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.includes('/channels')) {
        return new Response(JSON.stringify({ channels: [], platforms: [], webhookBaseUrl: 'https://example.com/hook' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify(currentState), { status: 200, headers: { 'Content-Type': 'application/json' } });
    });
    vi.stubGlobal('fetch', fetchMock);

    const container = render(<PersonalAgentPanel />);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    expect(container.textContent).toContain('Work Feishu');
    expect(container.textContent).toContain('Retro Space Shooter');
    // Raw tool call pills should no longer clutter chat bubbles
    expect(container.textContent).not.toContain('sessions_list');

    // Click centered Personal Agent › header to open drawer straight to Activity tab
    const identityBtn = container.querySelector('.om-pa-identity-btn') as HTMLButtonElement | null;
    expect(identityBtn).toBeTruthy();
    await act(async () => { identityBtn!.click(); });
    expect(container.querySelector('.om-pa-drawer')).toBeTruthy();
    // Drawer has 4 clean tabs with Sessions merged into Activity
    const tabLabels = [...container.querySelectorAll('button[role="tab"]')].map((b) => b.textContent?.trim());
    expect(tabLabels).toEqual(['Activity', 'Files', 'Memory', 'Customize']);
    expect(container.querySelector('.om-pa-activity-title')?.textContent).toBe('Retro Space Shooter');

    // Directly in Activity, open the row's More menu and inspect the managed session
    const moreBtn = container.querySelector('.om-pa-activity-row button[aria-label="More"]') as HTMLButtonElement | null;
    expect(moreBtn).toBeTruthy();
    await act(async () => { moreBtn!.click(); await Promise.resolve(); });
    const inspectItem = [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')]
      .find((el) => el.textContent?.trim() === 'Inspect');
    expect(inspectItem).toBeTruthy();
    await act(async () => { inspectItem!.click(); await Promise.resolve(); await Promise.resolve(); });
    expect(container.textContent).toContain('Inspected session digest.');

    // Filter unified Activity list via Search activity…
    const searchInput = container.querySelector<HTMLInputElement>('input[placeholder="Search activity…"]');
    expect(searchInput).toBeTruthy();
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      setter.call(searchInput, 'nomatch-xyz');
      searchInput!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(container.querySelectorAll('.om-pa-activity-row')).toHaveLength(0);
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      setter.call(searchInput, '');
      searchInput!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(container.querySelectorAll('.om-pa-activity-row').length).toBeGreaterThanOrEqual(1);

    // Switch to Memory tab: auto-extracted note visible without permanent manual form clutter
    const memoryTab = [...container.querySelectorAll('button[role="tab"]')].find(b => b.textContent?.trim() === 'Memory') as HTMLButtonElement;
    await act(async () => { memoryTab.click(); });
    expect(container.textContent).toContain('Concise Chinese');
    expect(container.querySelector('.om-pa-memory-form')).toBeNull();
    // Clicking + reveals the optional manual form
    const addManualBtn = container.querySelector('button[aria-label="Add manually"]') as HTMLButtonElement;
    await act(async () => { addManualBtn.click(); });
    expect(container.querySelector('.om-pa-memory-form')).toBeTruthy();

    // Delete memory item
    const removeBtn = container.querySelector('button[aria-label="Remove note"]') as HTMLButtonElement | null;
    expect(removeBtn).toBeTruthy();
    await act(async () => { removeBtn!.click(); await Promise.resolve(); await Promise.resolve(); });
    expect(container.textContent).not.toContain('Concise Chinese');

    // Switch to Customize tab and toggle Proactive updates (sets paused: true)
    const customizeTab = [...container.querySelectorAll('button[role="tab"]')].find(b => b.textContent?.trim() === 'Customize') as HTMLButtonElement;
    await act(async () => { customizeTab.click(); });
    const toggle = container.querySelector('.om-pa-setting-row button[role="switch"]') as HTMLButtonElement | null;
    expect(toggle).toBeTruthy();
    await act(async () => { toggle!.click(); await Promise.resolve(); await Promise.resolve(); });
    expect(currentState.profile.paused).toBe(true);

    // Typing "/" shows interactive slash-command menu above composer
    const textarea = container.querySelector('textarea') as HTMLTextAreaElement;
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')!.set!;
    await act(async () => {
      setter.call(textarea, '/');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const slashMenu = container.querySelector('.om-pa-slash-menu');
    expect(slashMenu).toBeTruthy();
    expect(slashMenu!.textContent).toContain('/tasks');
    expect(slashMenu!.textContent).toContain('/memory');
    expect(slashMenu!.textContent).toContain('/channels');

    // Send a normal turn via composer circular send button
    await act(async () => {
      setter.call(textarea, 'Show me status');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const sendBtn = container.querySelector('button[aria-label="Send"]') as HTMLButtonElement | null;
    expect(sendBtn).toBeTruthy();
    await act(async () => { sendBtn!.click(); await Promise.resolve(); await Promise.resolve(); });
    expect(container.textContent).toContain('Handled: Show me status');
  });

  it('opens Personal Agent directly in ChannelSettings and switches to Channels via header entry', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('personal-agent')) {
        return new Response(JSON.stringify(baseState), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response(JSON.stringify({ channels: [], platforms: [], webhookBaseUrl: 'https://example.com/hook' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }));

    const container = render(<ChannelSettings />);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    expect(container.querySelector('.om-pa-dot-orb')).toBeTruthy();
    const connectBtn = [...container.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Connect channel') as HTMLButtonElement;
    expect(connectBtn).toBeTruthy();

    const headerChannelsBtn = [...container.querySelectorAll('button')].find(b => b.textContent?.includes('Connect channels')) as HTMLButtonElement;
    expect(headerChannelsBtn).toBeTruthy();
    await act(async () => { headerChannelsBtn.click(); await Promise.resolve(); await Promise.resolve(); });
    expect(container.textContent).toContain('Feishu / Lark');
    expect(container.textContent).toContain('WeChat');
  });

  it('opens composer Connect channel popover and triggers onConnectPlatform', async () => {
    const onConnectPlatform = vi.fn();
    const onOpenChannels = vi.fn();
    vi.stubGlobal('fetch', vi.fn(async () =>
      new Response(JSON.stringify(baseState), { status: 200, headers: { 'Content-Type': 'application/json' } })));

    const container = render(
      <PersonalAgentPanel
        onConnectPlatform={onConnectPlatform}
        onOpenChannels={onOpenChannels}
      />,
    );
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    const trigger = [...container.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Connect channel') as HTMLButtonElement;
    expect(trigger).toBeTruthy();
    await act(async () => {
      trigger.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 }));
      trigger.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
      trigger.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0 }));
      trigger.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, button: 0 }));
      trigger.click();
      await Promise.resolve();
      await new Promise((r) => setTimeout(r, 30));
    });

    const wechatRow = [...document.body.querySelectorAll('button')].find(b => b.textContent?.includes('WeChat')) as HTMLButtonElement;
    if (!wechatRow) {
      throw new Error(`Popover did not render WeChat row. trigger aria-expanded=${trigger.getAttribute('aria-expanded')} html=${trigger.outerHTML.slice(0, 120)} bodyHasWeChat=${document.body.textContent?.includes('WeChat')}`);
    }
    await act(async () => { wechatRow.click(); });
    expect(onConnectPlatform).toHaveBeenCalledWith('wechat');
  });

  it('navigates Muse v3 views (For you, Follow up, About you), proactive push, and persona chat button', async () => {
    let currentState: PersonalAgentStateSnapshot = {
      ...structuredClone(baseState),
      messages: [
        ...structuredClone(baseState.messages),
        {
          id: 'm-proactive',
          role: 'assistant',
          proactive: true,
          title: 'Daily creative digest',
          text: '1 Work Agent project is ready to share.',
          source: { kind: 'schedule' },
          createdAt: '2026-12-19T12:05:00.000Z',
        },
      ],
    };

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/briefs/brief-1/feedback') && init?.method === 'POST') {
        const body = JSON.parse(String(init.body));
        currentState = {
          ...currentState,
          briefs: currentState.briefs.map((b) => (b.id === 'brief-1' ? { ...b, feedback: body.feedback } : b)),
        };
        return Response.json(currentState);
      }
      if (url.endsWith('/schedules') && init?.method === 'POST') {
        const body = JSON.parse(String(init.body));
        currentState = {
          ...currentState,
          schedules: [
            {
              id: 'sched-1',
              presetId: body.presetId,
              title: body.title || 'Daily creative digest',
              description: 'Automated daily digest',
              prompt: body.prompt || 'Summarize progress',
              kind: body.kind || 'briefing',
              cadence: body.cadence || 'daily',
              scheduleLabel: 'Every day · 09:00',
              status: 'active',
              runCount: 0,
              createdAt: '2026-12-19T12:06:00.000Z',
              updatedAt: '2026-12-19T12:06:00.000Z',
            },
          ],
        };
        return Response.json(currentState, { status: 201 });
      }
      if (url.endsWith('/schedules/sched-1/run') && init?.method === 'POST') {
        currentState = {
          ...currentState,
          schedules: currentState.schedules.map((s) => (s.id === 'sched-1' ? { ...s, runCount: 1 } : s)),
        };
        return Response.json(currentState);
      }
      return Response.json(currentState);
    });
    vi.stubGlobal('fetch', fetchMock);

    const container = render(<PersonalAgentPanel />);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    // Dialog shows Muse-style Proactive update badge
    expect(container.textContent).toContain('Proactive update');

    // Bottom 4-tab bar is removed to keep focus on the conversation.
    expect(container.querySelector('.om-pa-mode-nav')).toBeNull();

    // Open More views menu -> Picked for you and give thumbs up feedback
    const openMoreView = async (label: string) => {
      const moreBtn = container.querySelector<HTMLButtonElement>('button[aria-label="More views"]')!;
      expect(moreBtn).toBeTruthy();
      await act(async () => { moreBtn.click(); await Promise.resolve(); });
      const item = [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')]
        .find((el) => el.textContent?.includes(label));
      expect(item).toBeTruthy();
      await act(async () => { item!.click(); await Promise.resolve(); });
    };

    await openMoreView('Picked for you');
    expect(container.textContent).toContain('Try a neon boss remix');
    expect(container.textContent).toContain('Back to chat');
    const helpfulBtn = container.querySelector('button[aria-label="Helpful"]') as HTMLButtonElement;
    await act(async () => { helpfulBtn.click(); await Promise.resolve(); await Promise.resolve(); });
    expect(currentState.briefs[0]?.feedback).toBe('up');

    // Switch to Follow up, add a recommended preset, and run it now
    await openMoreView('Follow up');
    const addPresetBtn = [...container.querySelectorAll('button')].find(b => b.textContent?.includes('Add to follow-ups')) as HTMLButtonElement;
    expect(addPresetBtn).toBeTruthy();
    await act(async () => { addPresetBtn.click(); await Promise.resolve(); await Promise.resolve(); });
    expect(currentState.schedules.length).toBe(1);
    const runNowBtn = [...container.querySelectorAll('button')].find(b => b.textContent?.includes('Run now')) as HTMLButtonElement;
    expect(runNowBtn).toBeTruthy();
    await act(async () => { runNowBtn.click(); await Promise.resolve(); await Promise.resolve(); });
    expect(currentState.schedules[0]?.runCount).toBe(1);

    // Switch to About you and verify Memory summary narrative & Work Agent KPI overview
    await openMoreView('About you');
    expect(container.textContent).toContain('Memory summary');
    expect(container.textContent).toContain('concise Chinese replies');
    expect(container.textContent).toContain('Work Agent overview');
    expect(container.textContent).toContain('Active sessions');

    // Open drawer Customize tab and click "Chat to adjust persona"
    const identityBtn = container.querySelector('.om-pa-identity-btn') as HTMLButtonElement;
    await act(async () => { identityBtn.click(); });
    const customizeTab = [...container.querySelectorAll('button[role="tab"]')].find(b => b.textContent?.trim() === 'Customize') as HTMLButtonElement;
    await act(async () => { customizeTab.click(); });
    const personaChatBtn = [...container.querySelectorAll('button')].find(b => b.textContent?.includes('Chat to adjust persona')) as HTMLButtonElement;
    expect(personaChatBtn).toBeTruthy();
    await act(async () => { personaChatBtn.click(); });
    expect((container.querySelector('textarea') as HTMLTextAreaElement).value).toBe('/persona ');
  });

  it('opens unified / command & views palette, supports Chinese aliases, keyboard navigation, and @ mention target routing', async () => {
    const onConnectPlatform = vi.fn();
    let lastTurnBody: Record<string, unknown> | null = null;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/turns') && init?.method === 'POST') {
        lastTurnBody = JSON.parse(String(init.body));
        return Response.json({
          userMessage: baseState.messages[0],
          assistantMessage: { ...baseState.messages[1], text: 'Routed to target session.' },
          state: baseState,
        });
      }
      return Response.json(baseState);
    }));

    const container = render(<PersonalAgentPanel onConnectPlatform={onConnectPlatform} />);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    const textarea = container.querySelector('textarea') as HTMLTextAreaElement;
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')!.set!;
    const setText = async (val: string) => {
      await act(async () => {
        setter.call(textarea, val);
        textarea.setSelectionRange(val.length, val.length);
        textarea.dispatchEvent(new Event('input', { bubbles: true }));
      });
    };

    // 1. Typing "/" shows grouped Commands & views palette with clear explanations
    await setText('/');
    const slashMenu = container.querySelector('.om-pa-slash-menu[data-trigger="/"]');
    expect(slashMenu).toBeTruthy();
    expect(slashMenu!.textContent).toContain('Browse proactive briefs, approvals, and creative sparks');
    expect(slashMenu!.textContent).toContain('Manage recurring routines and scheduled tasks');
    expect(slashMenu!.textContent).toContain('/feishu');

    // Keyboard ArrowDown moves highlight to /follow-up and Enter opens Follow up view
    await act(async () => {
      textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
    });
    await act(async () => {
      textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    });
    expect(container.textContent).toContain('Tell me what matters and I will keep track');

    // Return to Dialog via Back to chat and test Chinese alias search "/飞书"
    const backBtn = [...container.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.includes('Back to chat'))!;
    expect(backBtn).toBeTruthy();
    await act(async () => { backBtn.click(); });
    const nextTextarea = container.querySelector('textarea') as HTMLTextAreaElement;
    const setNextText = async (val: string) => {
      await act(async () => {
        setter.call(nextTextarea, val);
        nextTextarea.setSelectionRange(val.length, val.length);
        nextTextarea.dispatchEvent(new Event('input', { bubbles: true }));
      });
    };
    await setNextText('/飞书');
    const feishuOption = [...container.querySelectorAll('.om-pa-slash-menu [role="option"]')].find(el => el.textContent?.includes('/feishu')) as HTMLButtonElement;
    expect(feishuOption).toBeTruthy();
    await act(async () => { feishuOption.click(); });
    expect(onConnectPlatform).toHaveBeenCalledWith('feishu');

    // 2. Typing "@" mid-sentence opens Mention palette listing live sessions, channels, memory, and studios
    await setNextText('帮我继续 @Retro');
    const mentionMenu = container.querySelector('.om-pa-slash-menu[data-trigger="@"]');
    expect(mentionMenu).toBeTruthy();
    expect(mentionMenu!.textContent).toContain('@Retro Space Shooter');

    // Select the session option -> attaches target chip and sends activeWorkerChatId
    const sessionOption = [...mentionMenu!.querySelectorAll('[role="option"]')].find(el => el.textContent?.includes('@Retro Space Shooter')) as HTMLButtonElement;
    expect(sessionOption).toBeTruthy();
    await act(async () => { sessionOption.click(); });
    expect(container.querySelector('.om-pa-attached-chip')?.textContent).toContain('Retro Space Shooter');

    const sendBtn = container.querySelector('button[aria-label="Send"]') as HTMLButtonElement;
    await act(async () => { sendBtn.click(); await Promise.resolve(); await Promise.resolve(); });
    expect(lastTurnBody).toMatchObject({ activeWorkerChatId: 'chat-game-1' });
  });

  it('syncs newly spawned sessions and live state updates into AgentTasksContext sidebar', async () => {
    vi.useFakeTimers();
    let chatsFetchCount = 0;
    let pollCount = 0;
    const spawnedSession = {
      chatId: 'chat-spawn-99',
      title: 'Neon Poster Task',
      state: 'running' as const,
      updatedAt: '2026-12-19T12:05:00.000Z',
      messageCount: 1,
      artifactCount: 0,
      pendingApprovalCount: 0,
      latestProjectKind: 'design' as const,
    };
    let serverChats = [
      {
        id: 'chat-game-1',
        title: 'Retro Space Shooter',
        engine: 'builtin',
        state: 'idle',
        artifactCount: 1,
        messageCount: 6,
        updatedAt: Date.parse('2026-12-19T12:00:00.000Z'),
        createdAt: Date.parse('2026-12-19T11:55:00.000Z'),
      },
    ];
    let currentState: PersonalAgentStateSnapshot = { ...idleState };

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/super-agent/chats') && (!init?.method || init.method === 'GET')) {
        chatsFetchCount += 1;
        return Response.json({ conversations: serverChats, externalTasks: [] });
      }
      if (url.includes('personal-agent/turns') && init?.method === 'POST') {
        serverChats = [
          {
            id: spawnedSession.chatId,
            title: spawnedSession.title,
            engine: 'builtin',
            state: 'running',
            artifactCount: 0,
            messageCount: 1,
            updatedAt: Date.parse(spawnedSession.updatedAt),
            createdAt: Date.parse(spawnedSession.updatedAt),
          },
          ...serverChats,
        ];
        currentState = {
          ...currentState,
          sessions: [spawnedSession, ...currentState.sessions],
          activities: [
            {
              id: 'act-spawn-99',
              kind: 'task',
              title: spawnedSession.title,
              summary: 'Running in background…',
              status: 'in_progress',
              chatId: spawnedSession.chatId,
              createdAt: spawnedSession.updatedAt,
              updatedAt: spawnedSession.updatedAt,
            },
          ],
        };
        return Response.json({
          userMessage: { id: 'u1', role: 'user', text: 'Create poster', source: { kind: 'web' }, createdAt: spawnedSession.updatedAt },
          assistantMessage: { id: 'a1', role: 'assistant', text: 'Started', source: { kind: 'web' }, activeWorkerChatId: spawnedSession.chatId, createdAt: spawnedSession.updatedAt },
          state: currentState,
        });
      }
      if (url.includes('personal-agent')) {
        pollCount += 1;
        if (pollCount >= 2 && currentState.sessions.some(s => s.chatId === 'chat-spawn-99' && s.state === 'running')) {
          currentState = {
            ...currentState,
            sessions: currentState.sessions.map(s =>
              s.chatId === 'chat-spawn-99'
                ? { ...s, state: 'idle', title: 'Neon Poster Done', artifactCount: 1, updatedAt: '2026-12-19T12:06:00.000Z' }
                : s,
            ),
            activities: currentState.activities.map(a =>
              a.chatId === 'chat-spawn-99' ? { ...a, status: 'completed', title: 'Neon Poster Done' } : a,
            ),
          };
          serverChats = serverChats.map(c =>
            c.id === 'chat-spawn-99'
              ? { ...c, state: 'idle', title: 'Neon Poster Done', artifactCount: 1, updatedAt: Date.parse('2026-12-19T12:06:00.000Z') }
              : c,
          );
        }
        return Response.json(currentState);
      }
      return Response.json({});
    });
    vi.stubGlobal('fetch', fetchMock);

    function SidebarProbe() {
      const ctx = useOptionalAgentTasks();
      return (
        <ul data-testid="sidebar-probe">
          {(ctx?.conversations ?? []).map(c => (
            <li key={c.id} data-id={c.id} data-state={c.state}>{c.title}</li>
          ))}
        </ul>
      );
    }

    const container = render(
      <AgentTasksProvider activeChatId={null}>
        <SidebarProbe />
        <PersonalAgentPanel />
      </AgentTasksProvider>,
    );
    await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });

    const initialFetches = chatsFetchCount;
    expect(container.querySelector('[data-testid="sidebar-probe"]')?.textContent).toContain('Retro Space Shooter');
    expect(container.querySelector('[data-testid="sidebar-probe"]')?.textContent).not.toContain('Neon Poster Task');

    // Send a new task in Odi -> sidebar immediately shows Neon Poster Task AND triggers fresh /chats fetch
    const textarea = container.querySelector('textarea') as HTMLTextAreaElement;
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
    await act(async () => {
      setter.call(textarea, 'Create poster');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const sendBtn = container.querySelector('button[aria-label="Send"]') as HTMLButtonElement;
    await act(async () => { sendBtn.click(); await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });

    const spawnItem = container.querySelector('[data-testid="sidebar-probe"] [data-id="chat-spawn-99"]');
    expect(spawnItem).toBeTruthy();
    expect(spawnItem?.getAttribute('data-state')).toBe('running');
    expect(chatsFetchCount).toBeGreaterThan(initialFetches);

    // Advance adaptive poll timer (2.5s while active) -> running -> idle & renamed title sync to sidebar
    await act(async () => { await vi.advanceTimersByTimeAsync(2_600); await Promise.resolve(); await Promise.resolve(); });
    const updatedItem = container.querySelector('[data-testid="sidebar-probe"] [data-id="chat-spawn-99"]');
    expect(updatedItem?.getAttribute('data-state')).toBe('idle');
    expect(updatedItem?.textContent).toBe('Neon Poster Done');
  });

  it('renders formatted Markdown and inline image artifact previews instead of raw markdown text', async () => {
    const assetId = '7fed9f14-fe4b-4a63-a16b-fca5f95da858';
    const versionId = '5d16676e-b0cf-45de-8f50-8c67155e54a3';
    const stateWithMedia: PersonalAgentStateSnapshot = {
      ...idleState,
      messages: [
        {
          id: 'ev-cat',
          role: 'event',
          title: 'Finished: 你帮我简单生成一张图看看',
          text: `给你生成了一张 **《小橘猫的海风》**\n\n[下载原图](/motion-api/assets/${assetId}/versions/${versionId}/file?download=1)`,
          source: { kind: 'worker', workerChatId: 'chat-game-1' },
          artifacts: [
            {
              id: 'art-cat',
              kind: 'asset-image',
              title: '小橘猫的海风',
              assetId,
              versionId,
              mimeType: 'image/png',
              width: 2048,
              height: 2048,
              previewUrl: `/motion-api/assets/${assetId}/versions/${versionId}/file`,
              downloadUrl: `/motion-api/assets/${assetId}/versions/${versionId}/file?download=1`,
            },
          ],
          createdAt: '2026-12-19T12:10:00.000Z',
        },
        {
          id: 'ev-legacy',
          role: 'event',
          title: 'Legacy media event',
          text: '[下载原图](/motion-api/assets/aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee/versions/11111111-2222-4333-8444-555555555555/file?download=1)',
          source: { kind: 'worker', workerChatId: 'chat-game-1' },
          createdAt: '2026-12-19T12:11:00.000Z',
        },
      ],
    };

    vi.stubGlobal('fetch', vi.fn(async () => Response.json(stateWithMedia)));
    const container = render(<PersonalAgentPanel />);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    // No raw markdown syntax should leak into visible text
    expect(container.textContent).not.toContain('**《小橘猫的海风》**');
    expect(container.textContent).not.toContain('(/motion-api/assets/');

    // Both structured and legacy messages render inline <img> previews (deduplicated to 1 per message)
    const imgs = [...container.querySelectorAll('img.om-pa-art-img')];
    expect(imgs).toHaveLength(2);
    expect(imgs[0]?.getAttribute('src')).toBe(`/motion-api/assets/${assetId}/versions/${versionId}/file`);
    expect(container.textContent).toContain('2048 × 2048');

    const downloadLinks = [...container.querySelectorAll('a.om-pa-art-btn[download]')];
    expect(downloadLinks.length).toBeGreaterThanOrEqual(2);
  });

  it('shows descriptive hover/focus tooltips on top-right header controls', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(MOCK_STATE)));
    const container = render(<PersonalAgentPanel />);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    const cases: Array<{ selector: string; expectText: string }> = [
      { selector: '.om-pa-top-ch-btn', expectText: 'Connect messaging apps' },
      { selector: 'button[aria-label="Alerts & notices"]', expectText: 'Check pending approvals' },
      { selector: 'button[aria-label="Toggle sidebar"]', expectText: 'Show side panel' },
      { selector: 'button[aria-label="Refresh"]', expectText: 'Sync latest tasks' },
    ];

    for (const { selector, expectText } of cases) {
      const btn = container.querySelector<HTMLElement>(selector);
      expect(btn, selector).not.toBeNull();
      act(() => btn!.focus());
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 260));
      });
      const tip = document.querySelector<HTMLElement>('.studio-tooltip[role="tooltip"]');
      expect(tip, `tooltip for ${selector}`).not.toBeNull();
      expect(tip!.textContent).toContain(expectText);
      act(() => btn!.blur());
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 120));
      });
    }
  });

  it('renders per-message hover metadata bars with timestamp, copy, reuse, save-to-memory, and follow-up actions', async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    const stateWithBoth: PersonalAgentStateSnapshot = {
      ...baseState,
      messages: [
        {
          id: 'u-hover-1',
          role: 'user',
          text: 'Help me design a cozy game',
          source: { kind: 'web' },
          createdAt: '2026-12-19T12:00:00.000Z',
        },
        {
          id: 'a-hover-1',
          role: 'assistant',
          title: 'Cozy concept',
          text: 'How about a seaside cat cottage with soft watercolor lighting?',
          source: { kind: 'web' },
          createdAt: '2026-12-19T12:01:00.000Z',
        },
      ],
    };

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/personal-agent/memories') && init?.method === 'PUT') {
        return Response.json(stateWithBoth);
      }
      if (url.includes('/reactions') && init?.method === 'POST') {
        const body = JSON.parse(String(init.body ?? '{}')) as { emoji?: string };
        return Response.json({
          ...stateWithBoth,
          messages: stateWithBoth.messages.map((m) => (
            m.id === 'a-hover-1'
              ? { ...m, reactions: [{ emoji: body.emoji ?? '👍', by: 'user', createdAt: '2026-12-19T12:02:00.000Z' }] }
              : m
          )),
        });
      }
      if (url.includes('/personal-agent/turns') && init?.method === 'POST') {
        const body = JSON.parse(String(init.body ?? '{}')) as { text?: string; replyToMessageId?: string };
        return Response.json({
          userMessage: {
            id: 'u2',
            role: 'user',
            text: body.text ?? '',
            source: { kind: 'web' },
            createdAt: '2026-12-19T12:03:00.000Z',
          },
          assistantMessage: {
            id: 'a2',
            role: 'assistant',
            text: 'Got it!',
            source: { kind: 'web' },
            createdAt: '2026-12-19T12:03:01.000Z',
          },
          state: stateWithBoth,
        });
      }
      return Response.json(stateWithBoth);
    });
    vi.stubGlobal('fetch', fetchMock);

    const container = render(<PersonalAgentPanel />);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    const userRow = container.querySelector<HTMLElement>('.om-pa-msg-row[data-role="user"]');
    const assistantRow = container.querySelector<HTMLElement>('.om-pa-msg-row[data-role="assistant"]');
    expect(userRow).not.toBeNull();
    expect(assistantRow).not.toBeNull();

    // Both rows carry a timestamp element inside the reserved hover meta bar.
    expect(userRow!.querySelector('.om-pa-msg-meta-bar time')).not.toBeNull();
    expect(assistantRow!.querySelector('.om-pa-msg-meta-bar time')).not.toBeNull();

    // Copy assistant message -> writes to clipboard and switches label to Copied.
    const copyBtn = assistantRow!.querySelector<HTMLButtonElement>('button[aria-label="Copy"]');
    expect(copyBtn).not.toBeNull();
    await act(async () => { copyBtn!.click(); await Promise.resolve(); });
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(assistantRow!.querySelector('button[aria-label="Copied"]')).not.toBeNull();

    // Tapback reaction popover -> click 👍 -> calls POST /reactions and renders embedded pill.
    const reactTrigger = assistantRow!.querySelector<HTMLButtonElement>('button[aria-label="Add reaction"]');
    expect(reactTrigger).not.toBeNull();
    await act(async () => { reactTrigger!.click(); await Promise.resolve(); });
    const thumbBtn = document.body.querySelector<HTMLButtonElement>('.om-pa-tapback-popover button[aria-label="👍"]');
    expect(thumbBtn).not.toBeNull();
    await act(async () => { thumbBtn!.click(); await Promise.resolve(); });
    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining('personal-agent/messages/a-hover-1/reactions'),
      expect.objectContaining({ method: 'POST' }),
    );
    expect(assistantRow!.querySelector('.om-pa-reaction-pill')?.textContent).toContain('👍');

    // Reply action shows the composer quote bar and sends replyToMessageId.
    const replyBtn = assistantRow!.querySelector<HTMLButtonElement>('button[aria-label="Reply to this message"]');
    expect(replyBtn).not.toBeNull();
    await act(async () => { replyBtn!.click(); await Promise.resolve(); });
    expect(container.querySelector('.om-pa-reply-bar')).not.toBeNull();
    const textarea = container.querySelector<HTMLTextAreaElement>('textarea')!;
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
      setter.call(textarea, 'Tell me more');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const sendBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Send"]');
    await act(async () => { sendBtn!.click(); await Promise.resolve(); await Promise.resolve(); });
    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining('personal-agent/turns'),
      expect.objectContaining({
        method: 'POST',
        body: expect.stringContaining('"replyToMessageId":"a-hover-1"'),
      }),
    );

    // More actions menu on assistant message -> Save to memory calls PUT /memories.
    const assistantMoreBtn = assistantRow!.querySelector<HTMLButtonElement>('button[aria-label="More actions"]');
    expect(assistantMoreBtn).not.toBeNull();
    await act(async () => { assistantMoreBtn!.click(); await Promise.resolve(); });
    const saveItem = [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((el) => el.textContent?.includes('Save to memory'));
    expect(saveItem).toBeTruthy();
    await act(async () => { saveItem!.click(); await Promise.resolve(); });
    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining('personal-agent/memories'),
      expect.objectContaining({ method: 'PUT' }),
    );

    // More actions menu on user message -> Reuse in composer restores user prompt text.
    const userMoreBtn = userRow!.querySelector<HTMLButtonElement>('button[aria-label="More actions"]');
    expect(userMoreBtn).not.toBeNull();
    await act(async () => { userMoreBtn!.click(); await Promise.resolve(); });
    const reuseItem = [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((el) => el.textContent?.includes('Reuse in composer'));
    expect(reuseItem).toBeTruthy();
    await act(async () => { reuseItem!.click(); await Promise.resolve(); });
    expect(textarea.value).toBe('Help me design a cozy game');
  });

  it('uses plain-language Continue here / Current task labels, Continuing pill prefix, and mode-nav tooltips', async () => {
    const stateWithFocus: PersonalAgentStateSnapshot = {
      ...baseState,
      profile: {
        ...baseState.profile,
        activeWorkerChatId: 'chat-game-1',
      },
      messages: [
        {
          id: 'ev-focused',
          role: 'event',
          title: 'Active task',
          text: 'Ready to keep iterating.',
          source: { kind: 'worker', workerChatId: 'chat-game-1' },
          actions: [
            { id: 'focus-chat-game-1', label: 'Focus', kind: 'focus', chatId: 'chat-game-1' },
            { id: 'focus-chat-other-2', label: 'Focus', kind: 'focus', chatId: 'chat-other-2' },
          ],
          createdAt: '2026-12-19T12:00:00.000Z',
        },
      ],
    };

    vi.stubGlobal('fetch', vi.fn(async () => Response.json(stateWithFocus)));
    const container = render(<PersonalAgentPanel />);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    const actionBtns = [...container.querySelectorAll<HTMLButtonElement>('.om-pa-action-btn')];
    expect(actionBtns.map((b) => b.textContent?.trim())).toEqual(['Current task', 'Continue here']);
    expect(actionBtns[0]?.disabled).toBe(true);
    expect(actionBtns[1]?.disabled).toBe(false);

    expect(container.querySelector('.om-pa-status-pill-prefix')?.textContent).toContain('Continuing');
    expect(container.querySelector('.om-pa-mode-nav')).toBeNull();

    const moreViewsBtn = container.querySelector<HTMLButtonElement>('button[aria-label="More views"]');
    expect(moreViewsBtn).toBeDefined();
    await act(async () => { moreViewsBtn!.click(); await Promise.resolve(); });
    const items = [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')].map((el) => el.textContent?.trim());
    expect(items.some((text) => text?.includes('Picked for you'))).toBe(true);
    expect(items.some((text) => text?.includes('Follow up'))).toBe(true);
    expect(items.some((text) => text?.includes('About you'))).toBe(true);
  });

  it('renders Presentation / Deck card with Copy link and deduplicated Files shelf with source session & More menu', async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    });

    const stateWithDeck: PersonalAgentStateSnapshot = {
      ...baseState,
      messages: [
        {
          id: 'a-deck-1',
          role: 'event',
          title: 'Finished: Retro Space Shooter',
          text: 'Your pitch deck is ready.',
          source: { kind: 'worker', workerChatId: 'chat-game-1' },
          artifacts: [
            {
              id: 'deck-1',
              kind: 'presentation-deck',
              title: 'Seed Round Pitch.pptx',
              url: '/motion-api/assets/deck-1/versions/v1/file',
              downloadUrl: '/motion-api/assets/deck-1/versions/v1/file?download=1',
            },
          ],
          links: [
            {
              label: 'Download Seed Round Pitch.pptx',
              url: 'http://127.0.0.1:4173/motion-api/assets/deck-1/versions/v1/file?download=1',
            },
            {
              label: 'Open session',
              url: 'http://127.0.0.1:4173/agent/chat-game-1',
              internalPath: '/agent/chat-game-1',
            },
          ],
          createdAt: '2026-12-19T12:00:00.000Z',
        },
      ],
    };

    const navigateSpy = vi.spyOn(window.history, 'pushState');
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(stateWithDeck)));
    const container = render(<PersonalAgentPanel />);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    expect(container.textContent).toContain('Seed Round Pitch.pptx');
    expect(container.textContent).toContain('Presentation / Deck');

    const copyLinkBtn = [...container.querySelectorAll<HTMLButtonElement>('.om-pa-art-btn')]
      .find((b) => b.textContent?.includes('Copy link'));
    expect(copyLinkBtn).toBeTruthy();
    await act(async () => { copyLinkBtn!.click(); await Promise.resolve(); });
    expect(writeText).toHaveBeenCalledWith(expect.stringContaining('/motion-api/assets/deck-1/versions/v1/file'));

    // Open drawer -> Activity tab shows rich summary + inline file chip (no duplicate full Files shelf)
    const identityBtn = container.querySelector<HTMLButtonElement>('.om-pa-identity-btn')!;
    await act(async () => { identityBtn.click(); });
    expect(container.querySelector('.om-pa-outputs-list')).toBeNull();
    expect(container.querySelector('.om-pa-activity-file-chip')?.textContent).toContain('Seed Round Pitch.pptx');

    // Switch to dedicated Files tab -> search input, deduplicated row, source session & More menu
    const filesTab = [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
      .find((b) => b.textContent?.trim() === 'Files');
    expect(filesTab).toBeTruthy();
    await act(async () => { filesTab!.click(); await Promise.resolve(); });
    expect(container.querySelector('input[placeholder="Search files…"]')).not.toBeNull();
    const outputsList = container.querySelector('.om-pa-outputs-list');
    expect(outputsList).not.toBeNull();
    expect(outputsList?.querySelectorAll('.om-pa-output-row')).toHaveLength(1);
    expect(outputsList?.textContent).toContain('Seed Round Pitch.pptx');
    expect(outputsList?.textContent).toContain('Retro Space Shooter');

    // Open row More menu -> confirms Source task + Open + Download + Copy link
    const moreBtn = outputsList!.querySelector<HTMLButtonElement>('button[aria-label="More"]')!;
    expect(moreBtn).toBeTruthy();
    await act(async () => {
      moreBtn.click();
      await Promise.resolve();
    });
    const menuPopup = document.body.querySelector('[role="menu"]');
    expect(menuPopup).not.toBeNull();
    expect(menuPopup?.textContent).toContain('Source task');
    expect(menuPopup?.textContent).toContain('Retro Space Shooter');
    expect(menuPopup?.textContent).toContain('Open');
    expect(menuPopup?.textContent).toContain('Download');
    expect(menuPopup?.textContent).toContain('Copy link');
    expect(outputsList?.querySelector('.om-pa-output-icon')?.getAttribute('data-tone')).toBe('slides');
    const linkChip = [...container.querySelectorAll<HTMLAnchorElement>('.om-pa-link-chip')]
      .find((a) => a.getAttribute('href') === '/agent/chat-game-1');
    expect(linkChip?.textContent).toContain('View task');

    // Close menu and verify 1-click source session button navigates directly to /agent/chat-game-1
    await act(async () => { moreBtn.click(); await Promise.resolve(); });
    const sourceBtn = outputsList!.querySelector<HTMLButtonElement>('.om-pa-output-source')!;
    expect(sourceBtn).toBeTruthy();
    await act(async () => { sourceBtn.click(); await Promise.resolve(); });
    expect(navigateSpy).toHaveBeenCalledWith(expect.anything(), '', '/agent/chat-game-1');
    navigateSpy.mockRestore();
  });

  it('resizes the right drawer via keyboard, pointer drag, and double-click reset with persistence', async () => {
    window.localStorage.removeItem('om.pa.drawerWidth');
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(baseState)));
    const container = render(<PersonalAgentPanel />);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    const identityBtn = container.querySelector<HTMLButtonElement>('.om-pa-identity-btn')!;
    await act(async () => { identityBtn.click(); });

    const resizer = container.querySelector<HTMLDivElement>('[role="separator"][aria-label="Resize side panel"]')!;
    expect(resizer).not.toBeNull();
    expect(resizer.getAttribute('aria-valuenow')).toBe('380');

    // Keyboard ArrowLeft widens, ArrowRight narrows
    await act(async () => {
      resizer.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
    });
    expect(resizer.getAttribute('aria-valuenow')).toBe('404');
    expect(window.localStorage.getItem('om.pa.drawerWidth')).toBe('404');

    await act(async () => {
      resizer.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    });
    expect(resizer.getAttribute('aria-valuenow')).toBe('380');

    // Pointer drag left updates CSS var imperatively with zero per-frame React churn, then commits on pointerup
    const canvas = container.querySelector<HTMLDivElement>('.om-pa-canvas')!;
    await act(async () => {
      resizer.dispatchEvent(new MouseEvent('pointerdown', { clientX: 800, bubbles: true, cancelable: true }));
      expect(canvas.dataset.resizing).toBe('true');
      expect(resizer.dataset.resizing).toBe('true');
      window.dispatchEvent(new MouseEvent('pointermove', { clientX: 780, bubbles: true }));
      window.dispatchEvent(new MouseEvent('pointermove', { clientX: 750, bubbles: true }));
      window.dispatchEvent(new MouseEvent('pointermove', { clientX: 720, bubbles: true }));
      window.dispatchEvent(new MouseEvent('pointermove', { clientX: 690, bubbles: true }));
      window.dispatchEvent(new MouseEvent('pointerup', { bubbles: true }));
    });
    expect(canvas.dataset.resizing).toBeUndefined();
    expect(resizer.dataset.resizing).toBeUndefined();
    expect(canvas.style.getPropertyValue('--om-pa-drawer-width')).toBe('490px');
    expect(Number(resizer.getAttribute('aria-valuenow'))).toBe(490);
    expect(window.localStorage.getItem('om.pa.drawerWidth')).toBe('490');

    // Double-click resets back to 380
    await act(async () => {
      resizer.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    });
    expect(resizer.getAttribute('aria-valuenow')).toBe('380');
    expect(window.localStorage.getItem('om.pa.drawerWidth')).toBe('380');
  });

  it('hides onboarding banner in active chats, renders incoming avatar gutter, and shows live Replying state', async () => {
    const emptyFetch = vi.fn(async () => Response.json({ ...baseState, messages: [] }));
    vi.stubGlobal('fetch', emptyFetch);
    const emptyContainer = render(<PersonalAgentPanel />);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(emptyContainer.querySelector('.om-pa-channel-banner')).not.toBeNull();
    emptyContainer.remove();

    let resolveTurn!: (res: Response) => void;
    const activeState: PersonalAgentStateSnapshot = {
      ...baseState,
      messages: [
        {
          id: 'a-greet-1',
          role: 'assistant',
          text: 'Hello! How can I help?',
          source: { kind: 'web' },
          createdAt: '2026-12-19T12:00:00.000Z',
        },
        {
          id: 'a-greet-2',
          role: 'assistant',
          text: 'I can track your tasks too.',
          source: { kind: 'web' },
          createdAt: '2026-12-19T12:00:30.000Z',
        },
      ],
    };

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes('/personal-agent/turns') && init?.method === 'POST') {
        return new Promise<Response>((resolve) => {
          resolveTurn = resolve;
        });
      }
      return Response.json(activeState);
    });
    vi.stubGlobal('fetch', fetchMock);

    const container = render(<PersonalAgentPanel />);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    // Active conversation hides the onboarding banner to keep focus on messages.
    expect(container.querySelector('.om-pa-channel-banner')).toBeNull();

    // Only the last bubble in a consecutive Odi group shows the avatar icon.
    const slots = [...container.querySelectorAll('.om-pa-msg-row[data-role="assistant"] .om-pa-msg-avatar-slot')];
    expect(slots).toHaveLength(2);
    expect(slots[0]?.querySelector('.om-pa-mini-icon')).toBeNull();
    expect(slots[1]?.querySelector('.om-pa-mini-icon')).not.toBeNull();

    // Send a message and inspect the in-flight replying state.
    const textarea = container.querySelector<HTMLTextAreaElement>('textarea')!;
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
      setter.call(textarea, 'Make a calm poster');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const sendBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Send"]')!;
    act(() => { sendBtn.click(); });
    await act(async () => { await Promise.resolve(); });

    expect(container.querySelector('.om-pa-identity-meta')?.textContent).toContain('Replying…');
    expect(container.querySelector('.om-pa-msg-pending')?.textContent).toContain('Sending…');
    const typingRow = container.querySelector('.om-pa-typing-row');
    expect(typingRow).not.toBeNull();
    expect(typingRow?.querySelector('.om-pa-mini-icon')).not.toBeNull();
    expect(typingRow?.textContent).toContain('Odi is replying…');

    await act(async () => {
      resolveTurn(Response.json({
        userMessage: {
          id: 'u-live',
          role: 'user',
          text: 'Make a calm poster',
          source: { kind: 'web' },
          createdAt: '2026-12-19T12:01:00.000Z',
        },
        assistantMessage: {
          id: 'a-live',
          role: 'assistant',
          text: 'On it!',
          source: { kind: 'web' },
          createdAt: '2026-12-19T12:01:02.000Z',
        },
        state: activeState,
      }));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.querySelector('.om-pa-typing-row')).toBeNull();
    expect(container.querySelector('.om-pa-msg-pending')).toBeNull();
  });

  it('deduplicates persisted user messages during an in-flight turn, blocks rapid double-sends, and ignores IME Enter', async () => {
    let resolveTurn!: (res: Response) => void;
    let turnPosts = 0;
    let servePersistedUser = false;

    const initialState: PersonalAgentStateSnapshot = {
      ...baseState,
      messages: [
        {
          id: 'a-prev',
          role: 'assistant',
          text: 'Ready when you are.',
          source: { kind: 'web' },
          createdAt: '2026-12-20T02:30:00.000Z',
        },
      ],
    };

    const persistedState: PersonalAgentStateSnapshot = {
      ...initialState,
      messages: [
        ...initialState.messages,
        {
          id: 'u-persisted-1',
          role: 'user',
          text: '你会做什么？',
          source: { kind: 'web' },
          createdAt: '2026-12-20T02:35:41.857Z',
        },
      ],
    };

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/personal-agent/turns') && init?.method === 'POST') {
        turnPosts += 1;
        return new Promise<Response>((resolve) => {
          resolveTurn = resolve;
        });
      }
      return Response.json(servePersistedUser ? persistedState : initialState);
    });
    vi.stubGlobal('fetch', fetchMock);

    const container = render(<PersonalAgentPanel />);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    const textarea = container.querySelector<HTMLTextAreaElement>('textarea')!;
    const setDraft = (value: string) => {
      act(() => {
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
        setter.call(textarea, value);
        textarea.dispatchEvent(new Event('input', { bubbles: true }));
      });
    };

    // 1. IME composition Enter must NOT send.
    setDraft('你会做什么？');
    act(() => {
      textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, isComposing: true }));
    });
    await act(async () => { await Promise.resolve(); });
    expect(turnPosts).toBe(0);

    // 2. Rapid double-send must only submit ONE POST /personal-agent/turns.
    const sendBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Send"]')!;
    act(() => {
      sendBtn.click();
      sendBtn.click();
    });
    await act(async () => { await Promise.resolve(); });
    expect(turnPosts).toBe(1);
    expect(container.querySelector('.om-pa-msg-pending')).not.toBeNull();
    expect(container.querySelector('.om-pa-typing-row')).not.toBeNull();

    // 3. Manual refresh returns a snapshot that ALREADY includes the persisted user bubble.
    servePersistedUser = true;
    const refreshBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Refresh"]')!;
    await act(async () => {
      refreshBtn.click();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    const userBubbles = [...container.querySelectorAll('.om-pa-msg[data-role="user"]')]
      .filter((el) => el.textContent?.trim() === '你会做什么？');
    expect(userBubbles).toHaveLength(1);
    expect(container.querySelector('.om-pa-msg-pending')).toBeNull();
    expect(container.querySelector('.om-pa-typing-row')).not.toBeNull();

    await act(async () => {
      resolveTurn(Response.json({
        userMessage: persistedState.messages[1],
        assistantMessage: {
          id: 'a-reply-1',
          role: 'assistant',
          text: '我可以帮你设计、写代码、做视频和游戏。',
          source: { kind: 'web' },
          createdAt: '2026-12-20T02:35:57.814Z',
        },
        state: {
          ...persistedState,
          messages: [
            ...persistedState.messages,
            {
              id: 'a-reply-1',
              role: 'assistant',
              text: '我可以帮你设计、写代码、做视频和游戏。',
              source: { kind: 'web' },
              createdAt: '2026-12-20T02:35:57.814Z',
            },
          ],
        },
      }));
      await Promise.resolve();
      await Promise.resolve();
    });

    const finalUserBubbles = [...container.querySelectorAll('.om-pa-msg[data-role="user"]')]
      .filter((el) => el.textContent?.trim() === '你会做什么？');
    expect(finalUserBubbles).toHaveLength(1);
    expect(container.querySelector('.om-pa-typing-row')).toBeNull();
  });

  it('supports loading archived pages across polls, /compact & /recall palette commands, and archive search in Memory drawer', async () => {
    const olderMsg = {
      id: 'm-arch-1',
      role: 'user' as const,
      text: 'Early sky lantern decision',
      source: { kind: 'channel' as const, platform: 'feishu' as const, channelName: 'Team' },
      createdAt: '2026-12-01T10:00:00.000Z',
    };
    const archiveState: PersonalAgentStateSnapshot = {
      ...baseState,
      profile: {
        ...baseState.profile,
        compactedDigest: 'Rolling summary: sky lantern palette chosen.',
        compactedThroughMessageId: 'm-arch-1',
        compactedMessageCount: 1,
        compactionCount: 1,
      },
      contextStatus: {
        totalMessages: 3,
        archivedMessages: 1,
        activeWindowMessages: 2,
        uncompactedMessages: 2,
        compactedThroughMessageId: 'm-arch-1',
        compactedMessageCount: 1,
        compactionCount: 1,
        lastCompactedAt: '2026-12-19T12:00:00.000Z',
        hasMoreOlderMessages: true,
        estimatedActiveTokens: 120,
        latestCompaction: null,
      },
    };

    let compactPosted = false;
    let exportFetched = false;
    let deletedMessageId: string | null = null;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/personal-agent/messages?before=')) {
        return Response.json({
          messages: [olderMsg],
          hasMore: false,
          totalMessages: 3,
          oldestMessageId: 'm-arch-1',
          newestMessageId: 'm-arch-1',
        });
      }
      if (url.includes('/personal-agent/messages/export')) {
        exportFetched = true;
        return Response.json({
          exportedAt: '2026-12-20T00:00:00.000Z',
          totalMessages: 3,
          returnedCount: 3,
          hasMore: false,
          nextAfterMessageId: null,
          redactedSecrets: true,
          messages: [olderMsg],
        });
      }
      if (url.includes('/personal-agent/messages/m-arch-1') && init?.method === 'DELETE') {
        deletedMessageId = 'm-arch-1';
        return Response.json({
          ...archiveState,
          contextStatus: {
            ...archiveState.contextStatus!,
            totalMessages: 2,
          },
        });
      }
      if (url.includes('/personal-agent/messages/search?')) {
        return Response.json({
          query: 'lantern',
          hits: [{
            messageId: 'm-arch-1',
            index: 0,
            createdAt: olderMsg.createdAt,
            role: 'user',
            origin: 'feishu (Team)',
            snippet: 'Early sky lantern decision',
            score: 8,
            hasArtifacts: false,
          }],
        });
      }
      if (url.includes('/personal-agent/compact') && init?.method === 'POST') {
        compactPosted = true;
        return Response.json({
          compacted: true,
          coveredCount: 1,
          mode: 'llm',
          trigger: 'manual',
          promotedMemories: 0,
          summary: archiveState.profile.compactedDigest,
          state: archiveState,
        });
      }
      return Response.json(archiveState);
    });
    vi.stubGlobal('fetch', fetchMock);

    const container = render(<PersonalAgentPanel />);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    // 1. Load earlier messages button appears and prepends archived message.
    const loadOlderBtn = [...container.querySelectorAll('button')]
      .find((b) => b.textContent?.includes('Load earlier messages'))!;
    expect(loadOlderBtn).toBeTruthy();
    await act(async () => {
      loadOlderBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.textContent).toContain('Early sky lantern decision');

    // 2. Refresh poll must preserve loaded older messages.
    const refreshBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Refresh"]')!;
    await act(async () => {
      refreshBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.textContent).toContain('Early sky lantern decision');

    // 3. Slash palette contains /compact and /recall.
    const textarea = container.querySelector<HTMLTextAreaElement>('textarea')!;
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
      setter.call(textarea, '/');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
      textarea.focus();
    });
    expect(container.textContent).toContain('/compact');
    expect(container.textContent).toContain('/recall');

    // 4. Memory drawer renders Conversation archive card, rolling summary, Compact now, and search.
    const memoryPill = [...container.querySelectorAll('.om-pa-composer-pill')]
      .find((b) => b.textContent?.includes('Memory')) as HTMLButtonElement;
    act(() => { memoryPill.click(); });
    expect(container.textContent).toContain('Conversation archive');
    expect(container.textContent).toContain('Rolling summary');
    expect(container.textContent).toContain('sky lantern palette chosen');

    const compactBtn = [...container.querySelectorAll('.om-pa-archive-card button')]
      .find((b) => b.textContent?.includes('Compact now')) as HTMLButtonElement;
    await act(async () => {
      compactBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(compactPosted).toBe(true);

    const archiveSearchInput = container.querySelector<HTMLInputElement>('.om-pa-archive-search-form input')!;
    const archiveForm = container.querySelector<HTMLFormElement>('.om-pa-archive-search-form')!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      setter.call(archiveSearchInput, 'lantern');
      archiveSearchInput.dispatchEvent(new Event('input', { bubbles: true }));
      archiveForm.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.querySelector('.om-pa-archive-hit-row')?.textContent).toContain('Early sky lantern decision');

    const exportBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Export archive"]')!;
    await act(async () => {
      exportBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(exportFetched).toBe(true);

    const deleteHitBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Delete message"]')!;
    await act(async () => {
      deleteHitBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(deletedMessageId).toBe('m-arch-1');
  });

  it('renders flex-sibling scroll arrows, fade masks, and wheel-to-horizontal scroll when drawer tabs overflow', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(baseState)));
    const container = render(<PersonalAgentPanel />);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    const toggleBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Toggle sidebar"]')!;
    act(() => { toggleBtn.click(); });

    const tabs = container.querySelector<HTMLDivElement>('.om-pa-drawer-tabs')!;
    expect(tabs).toBeTruthy();

    let currentScrollLeft = 0;
    const maxScroll = 240;
    Object.defineProperty(tabs, 'clientWidth', { configurable: true, get: () => 220 });
    Object.defineProperty(tabs, 'scrollWidth', { configurable: true, get: () => 460 });
    Object.defineProperty(tabs, 'scrollLeft', {
      configurable: true,
      get: () => currentScrollLeft,
      set: (value: number) => {
        currentScrollLeft = Math.max(0, Math.min(maxScroll, value));
      },
    });
    tabs.scrollBy = ({ left = 0 }: ScrollToOptions) => {
      currentScrollLeft = Math.max(0, Math.min(maxScroll, currentScrollLeft + left));
    };

    await act(async () => {
      tabs.dispatchEvent(new Event('scroll'));
      await new Promise((resolve) => requestAnimationFrame(() => resolve(undefined)));
    });

    const rightArrow = container.querySelector<HTMLButtonElement>('button[aria-label="Scroll tabs right"]');
    expect(rightArrow).toBeTruthy();
    expect(container.querySelector('button[aria-label="Scroll tabs left"]')).toBeNull();
    expect(tabs.getAttribute('data-fade-right')).toBe('true');
    expect(tabs.getAttribute('data-fade-left')).toBeNull();

    // Clicking the right arrow scrolls horizontally and reveals the left arrow
    act(() => { rightArrow!.click(); });
    expect(currentScrollLeft).toBeGreaterThan(0);
    expect(container.querySelector('button[aria-label="Scroll tabs left"]')).toBeTruthy();
    expect(tabs.getAttribute('data-fade-left')).toBe('true');

    // Vertical wheel translates cleanly into horizontal scrollLeft
    const beforeWheel = currentScrollLeft;
    act(() => {
      tabs.dispatchEvent(new WheelEvent('wheel', { deltaY: 60, bubbles: true, cancelable: true }));
    });
    expect(currentScrollLeft).toBeGreaterThan(beforeWheel);
    expect(currentScrollLeft).toBe(beforeWheel + 60);
  });

  it('synthesizes sessions missing from activities into the unified Activity tab and filters them', async () => {
    const stateWithExtraSession: PersonalAgentStateSnapshot = {
      ...baseState,
      sessions: [
        ...baseState.sessions,
        {
          chatId: 'chat-extra-99',
          title: 'Unlisted Audio Mix',
          state: 'running',
          previewText: 'Mastering background synth stem',
          artifactCount: 0,
          pendingApprovalCount: 1,
          updatedAt: '2026-12-19T12:15:00.000Z',
        },
      ],
    };
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(stateWithExtraSession)));
    const container = render(<PersonalAgentPanel />);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    const toggleBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Toggle sidebar"]')!;
    act(() => { toggleBtn.click(); });

    expect(container.textContent).toContain('Unlisted Audio Mix');
    expect(container.textContent).toContain('1 approval');

    // Urgent inline Approve & Stop actions render directly on the running/approval row
    const urgentRow = [...container.querySelectorAll('.om-pa-activity-row')]
      .find((el) => el.textContent?.includes('Unlisted Audio Mix'));
    expect(urgentRow?.querySelector('.om-pa-activity-urgent')?.textContent).toContain('Approve');
    expect(urgentRow?.querySelector('.om-pa-activity-urgent')?.textContent).toContain('Stop');

    // Search filters strictly to the synthesized session
    const searchInput = container.querySelector<HTMLInputElement>('input[placeholder="Search activity…"]')!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      setter.call(searchInput, 'audio mix');
      searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const rows = container.querySelectorAll('.om-pa-activity-row');
    expect(rows).toHaveLength(1);
    expect(rows[0]?.textContent).toContain('Unlisted Audio Mix');
  });

  it('renders non-clickable activity items as static divs rather than disabled buttons', async () => {
    const stateWithStaticAndClickable: PersonalAgentStateSnapshot = {
      ...baseState,
      activities: [
        {
          id: 'act-compact',
          kind: 'memory',
          title: 'Compacted context',
          summary: '12 messages folded (extractive)',
          status: 'completed',
          createdAt: '2026-12-19T12:10:00.000Z',
          updatedAt: '2026-12-19T12:10:00.000Z',
        },
        {
          id: 'act-session',
          kind: 'session',
          title: 'Orange Cat Sketch',
          summary: 'Running in background…',
          status: 'in_progress',
          chatId: 'chat-cat',
          createdAt: '2026-12-19T12:09:00.000Z',
          updatedAt: '2026-12-19T12:09:00.000Z',
        },
      ],
    };
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(stateWithStaticAndClickable)));
    const container = render(<PersonalAgentPanel />);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    const toggleBtn = container.querySelector<HTMLButtonElement>('button[aria-label="Toggle sidebar"]')!;
    act(() => { toggleBtn.click(); });

    const allRows = [...container.querySelectorAll('.om-pa-activity-row')];
    const compactRow = allRows.find((el) => el.textContent?.includes('Compacted context'));
    const sessionRow = allRows.find((el) => el.textContent?.includes('Orange Cat Sketch'));

    expect(compactRow?.getAttribute('data-clickable')).toBeNull();
    const compactMain = compactRow?.querySelector('.om-pa-activity-main');
    expect(compactMain?.tagName).toBe('DIV');
    expect(compactMain?.getAttribute('data-static')).toBe('true');

    expect(sessionRow?.getAttribute('data-clickable')).toBe('true');
    const sessionMain = sessionRow?.querySelector('.om-pa-activity-main');
    expect(sessionMain?.tagName).toBe('BUTTON');
    expect((sessionMain as HTMLButtonElement | null)?.disabled).toBe(false);
  });
});
