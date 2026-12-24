// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SuperAgentChat } from '../../../shared/super-agent';
import { I18nProvider } from '../i18n/I18n';
import { ExecutionTimeline } from './ExecutionTimeline';

vi.mock('../motion/gatewayClient', () => ({ gatewayRequest: vi.fn(async () => ({ state: 'signed-out', consoleUrl: '' })) }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(async () => {
  if (root) {
    await act(async () => {
      root!.unmount();
    });
    root = null;
  }
  container?.remove();
  container = null;
});

const timelineCallbacks = {
  onOpenArtifactId: () => {},
  onPreviewAttachment: () => {},
  onCopyText: () => {},
  onApprove: () => {},
};

describe('Pilot execution timeline', () => {
  async function render(node: React.ReactNode) {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(<I18nProvider initialLocale="en">{node}</I18nProvider>);
    });
  }

  it('shows the active Pilot step, follows only at the bottom and folds the persisted record', async () => {
    const now = Date.now();
    const chat: SuperAgentChat = {
      id: 'timer', title: 'Timer', model: 'default', reasoning: 'default', permissionMode: 'on-request',
      createdAt: now, updatedAt: now, artifacts: [], approvals: [], engine: 'pilot', intent: 'website', state: 'running',
      turnActivity: { phase: 'thinking', startedAt: now, updatedAt: now },
      messages: [{ id: 'u', role: 'user', text: 'Create a timer', createdAt: now }],
    };
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    const show = async () => act(async () => root!.render(
      <I18nProvider initialLocale="en">
        <ExecutionTimeline {...timelineCallbacks} chat={structuredClone(chat)} busy={chat.state === 'running'} sending={false} />
      </I18nProvider>,
    ));
    await show();
    const summary = () => container!.querySelector<HTMLButtonElement>('.om-sa-work-summary-btn')!;
    const thought = () => container!.querySelector<HTMLButtonElement>('.om-sa-reasoning-trigger')!;
    expect(summary().getAttribute('aria-expanded')).toBe('true');
    expect(container.querySelector('.om-sa-live-reply-phase')).toBeTruthy();
    expect(summary().textContent).toContain('Executing');
    expect(thought()).toBeNull();
    chat.turnActivity!.phase = 'connecting';
    chat.turnActivity!.label = 'private-provider/model';
    await show();
    expect(container.textContent).not.toContain('private-provider');
    chat.turnActivity!.phase = 'thinking';
    chat.messages.push({ id: 'r', role: 'reasoning', text: 'Plan', status: 'streaming', createdAt: now });
    await show();
    expect(thought()?.textContent).toBe('Thinking');
    expect(thought().getAttribute('aria-expanded')).toBe('true');
    expect(container.querySelector('.om-sa-live-reply-phase')).toBeNull();
    await act(async () => thought().click());
    expect(summary().getAttribute('aria-expanded')).toBe('true');
    expect(thought().getAttribute('aria-expanded')).toBe('false');
    chat.messages[1]!.text += ' for';
    await show();
    expect(container.querySelector('.om-sa-reasoning-body')).toBeNull();
    await act(async () => thought().click());
    const body = container.querySelector<HTMLElement>('.om-sa-reasoning-body')!;
    expect(body.textContent).toBe('Plan for');
    expect(thought().getAttribute('aria-controls')).toBe(body.id);
    Object.defineProperties(body, { scrollHeight: { value: 480 }, clientHeight: { value: 96 } });
    chat.messages[1]!.text += ' the timer';
    await show();
    expect(body.scrollTop).toBeGreaterThanOrEqual(384);
    body.scrollTop = 10;
    body.dispatchEvent(new Event('scroll'));
    chat.messages[1]!.text += ' layout';
    await show();
    expect(body.scrollTop).toBe(10);
    chat.messages[1] = { ...chat.messages[1]!, status: 'completed', durationMs: 2100 };
    chat.messages.push({ id: 'note', role: 'assistant', phase: 'commentary', text: 'Build the dial', createdAt: now + 2100 },
      { id: 't', role: 'tool', text: 'read', createdAt: now + 2200,
        toolEvent: { callId: 'c', tool: 'read', label: 'Read', category: 'file_read', status: 'completed', summary: 'index.html', durationMs: 320, startedAt: now + 2200 } });
    await show();
    expect(thought()).toBeNull();
    expect(container.querySelector('.om-sa-reasoning-body')).toBeNull();
    expect(container.textContent).not.toContain('Build the dial');
    expect(container.textContent).not.toContain('index.html');
    const history = container.querySelector<HTMLButtonElement>('.om-sa-pilot-history button')!;
    await act(async () => history.click());
    expect(container.querySelector('.om-sa-reasoning-body')?.textContent).toContain('Plan for the timer layout');
    const files = container.querySelector<HTMLButtonElement>('.om-sa-pilot-history button:last-child')!;
    await act(async () => files.click());
    expect(container.textContent).toMatch(/index.html.*320ms/);
    chat.messages.push({ id: 't2', role: 'tool', text: 'read', createdAt: now + 2600,
      toolEvent: { callId: 'c2', tool: 'read', label: 'Read', category: 'file_read', status: 'running', startedAt: now + 2600 } });
    chat.turnActivity!.phase = 'tool';
    await show();
    expect(container.querySelector('.om-sa-pilot-current')?.textContent).toContain('Reading project files');
    chat.messages[4]!.toolEvent!.status = 'completed';
    chat.turnActivity!.phase = 'thinking';
    chat.messages.push({ id: 'n', role: 'assistant', phase: 'commentary', text: 'Check the dial', createdAt: now + 2700 });
    await show();
    expect(container.querySelector('.om-sa-pilot-current')?.textContent).toBe('Check the dial');
    chat.messages.push({ id: 'r2', role: 'reasoning', text: 'Second thought', status: 'streaming', createdAt: now + 2800 });
    await show();
    expect(thought().getAttribute('aria-expanded')).toBe('true');
    expect(container.querySelector('.om-sa-pilot-current .om-sa-reasoning-body')?.textContent).toBe('Second thought');
    expect(container.querySelectorAll('.om-sa-pilot-history button').length).toBeLessThanOrEqual(3);
    chat.turnActivity!.plan = [{ status: 'in_progress', content: 'Review spacing' }];
    await show();
    expect(container.querySelector('.om-sa-pilot-current')?.textContent).toMatch(/Review spacing.*Second thought/);
    chat.messages[6]!.status = 'completed';
    chat.state = 'idle';
    chat.turnActivity = undefined;
    chat.messages.push({ id: 'a', role: 'assistant', text: 'Done', createdAt: now + 3000 });
    await show();
    expect(summary().getAttribute('aria-expanded')).toBe('false');
    expect(summary().textContent).toContain('Completed');
    expect(container.textContent).toContain('Done');
    await act(async () => summary().click());
    expect(container.querySelectorAll('.om-sa-reasoning-trigger')).toHaveLength(2);
    await act(async () => thought().click());
    expect(container.querySelector('.om-sa-reasoning-body')?.textContent).toContain('Plan for the timer layout');
  });

  it('opens unlabeled Pilot chats with a collapsible creator digest and hides raw JSON or redundant Kernel v2 enum summaries (OPEND-6920)', async () => {
    const now = Date.now();
    const chat: SuperAgentChat = {
      id: 'chat-pilot-digest-clean',
      title: 'Tile Match',
      engine: 'pilot',
      runtimeId: 'service:pilot',
      model: 'vela/claude-sonnet-4-5',
      permissionMode: 'auto',
      state: 'running',
      createdAt: now - 15_000,
      updatedAt: now,
      turnActivity: { phase: 'thinking', startedAt: now - 15_000, updatedAt: now },
      messages: [
        { id: 'u1', role: 'user', text: 'Make a tile match puzzle', createdAt: now - 15_000 },
        {
          id: 'a1',
          role: 'assistant',
          text: 'I will build an original tile-matching game first.',
          phase: 'commentary',
          status: 'completed',
          createdAt: now - 14_000,
        },
        {
          id: 'tool:c1',
          role: 'tool',
          text: 'opendesign_project_write',
          createdAt: now - 12_000,
          toolEvent: {
            callId: 'c1',
            tool: 'opendesign_project_write',
            label: 'Created interactive game project',
            status: 'completed',
            category: 'mcp',
            summary: '{"ok":true,"projectId":"legacy-raw-json"}',
            startedAt: now - 12_000,
            finishedAt: now - 11_000,
            durationMs: 1_000,
          },
        },
        {
          id: 'tool:c2',
          role: 'tool',
          text: 'opendesign_project_write',
          createdAt: now - 10_000,
          toolEvent: {
            callId: 'c2',
            tool: 'opendesign_project_write',
            label: 'Updated game status',
            status: 'completed',
            category: 'mcp',
            summary: 'set_status',
            startedAt: now - 10_000,
            finishedAt: now - 9_500,
            durationMs: 500,
          },
        },
        {
          id: 'tool:c3',
          role: 'tool',
          text: 'generate_media',
          createdAt: now - 9_000,
          toolEvent: {
            callId: 'c3',
            tool: 'generate_media',
            label: 'Generated image',
            status: 'failed',
            category: 'media',
            summary: '[media_error:quota] Out of credit',
            startedAt: now - 9_000,
            finishedAt: now - 8_500,
            durationMs: 500,
          },
        },
      ],
      artifacts: [],
      approvals: [],
    };

    await render(
      <I18nProvider initialLocale="zh-CN">
        <ExecutionTimeline
          chat={chat}
          busy
          sending={false}
          onOpenArtifactId={vi.fn()}
          onPreviewAttachment={vi.fn()}
          onCopyText={vi.fn()}
          onApprove={vi.fn()}
        />
      </I18nProvider>,
    );

    expect(container!.querySelector('.om-sa-work-items')).toBeTruthy();
    // A manual collapse still offers the creator digest before intent classification.
    await act(async () => {
      container!.querySelector<HTMLButtonElement>('.om-sa-work-summary-btn')!.click();
    });
    expect(container!.querySelector('.om-sa-work-items')).toBeNull();
    const digest = container!.querySelector('.om-sa-live-digest');
    expect(digest).not.toBeNull();
    expect(digest!.textContent).toContain('已创建交互式游戏项目');
    expect(digest!.textContent).toContain('已更新游戏阶段状态');
    expect(digest!.textContent).toContain('正在思考…');

    // Expanding L2 hides legacy raw JSON and redundant Kernel v2 action summaries, while preserving bracketed errors
    await act(async () => {
      container!.querySelector<HTMLButtonElement>('.om-sa-work-summary-btn')!.click();
    });
    const expanded = container!.querySelector('.om-sa-work-items');
    expect(expanded).not.toBeNull();
    expect(expanded!.textContent).not.toContain('legacy-raw-json');
    expect(expanded!.textContent).not.toContain('set_status');
    expect(expanded!.textContent).toContain('[media_error:quota] Out of credit');
  });
});
