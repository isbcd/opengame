// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { apiUrl } from '../../../../shared/api-paths';
import type { ChannelSummary } from '../../../../shared/channels';
import { I18nProvider } from '../../i18n/I18n';
import { ChannelSettings } from '../ChannelSettings';
import { resetChannelSetupGuideCacheForTests } from './ChannelSetupGuide';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

function makeChannel(overrides: Partial<ChannelSummary> = {}): ChannelSummary {
  return {
    id: 'ch_feishu_1',
    workspaceId: 'ws_1',
    ownerId: 'user_1',
    platform: 'feishu',
    name: 'Feishu Workspace Bot',
    enabled: true,
    transport: 'feishu_ws',
    config: {
      domain: 'feishu',
      accessPolicy: 'pairing',
      allowedSenders: [],
      groupRequireMention: true,
      paidGenerationPolicy: 'auto',
      allowWebDeploy: true,
      requireDeployApproval: false,
    },
    credentials: {
      configuredFields: ['appId', 'appSecret'],
      hints: { appId: 'cli_a1***99', appSecret: 'sec_***42' },
    },
    hasWebhookSecret: false,
    webhookUrl: '',
    botIdentity: {
      botId: 'bot_1',
      botName: 'Odi Feishu Bot',
      teamName: 'OpenDesign Cloud',
    },
    status: 'connected',
    lastError: null,
    lastConnectedAt: '2026-04-01T10:00:00.000Z',
    lastEventAt: '2026-04-01T10:05:00.000Z',
    createdAt: '2026-04-01T09:00:00.000Z',
    updatedAt: '2026-04-01T10:05:00.000Z',
    ...overrides,
  };
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  resetChannelSetupGuideCacheForTests();
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

async function flushMicrotasks() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe('ChannelSettings test connection i18n (OPEND-8975)', () => {
  it('localizes Test Connection success toasts and draft modal status for Slack, Feishu, and Discord in zh-CN', async () => {
    const slackSaved = makeChannel({
      id: 'ch_slack_1',
      platform: 'slack',
      name: 'Slack Bot',
      transport: 'slack_socket_mode',
      botIdentity: { botId: 'U1', botUsername: 'odi_bot', botName: 'odi_bot', teamName: 'Acme Workspace' },
    });
    const feishuSaved = makeChannel({
      id: 'ch_feishu_i18n',
      platform: 'feishu',
      name: 'Feishu Bot',
      transport: 'feishu_ws',
      botIdentity: { botId: 'ou_bot', botName: 'Odi 飞书助手' },
    });
    const discordSaved = makeChannel({
      id: 'ch_discord_i18n',
      platform: 'discord',
      name: 'Discord Bot',
      transport: 'discord_gateway',
      botIdentity: { botId: '999', botUsername: 'odi_dc', botName: 'Odi DC' },
    });

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = (init?.method ?? 'GET').toUpperCase();
        if (url.endsWith(apiUrl('channels')) && method === 'GET') {
          return jsonResponse({ channels: [slackSaved, feishuSaved, discordSaved] });
        }
        if (url.endsWith(apiUrl('channels/ch_slack_1/test')) && method === 'POST') {
          return jsonResponse({
            ok: true,
            message: 'Connected to Acme Workspace as @odi_bot',
            botIdentity: { botId: 'U1', botUsername: 'odi_bot', botName: 'odi_bot', teamName: 'Acme Workspace' },
          });
        }
        if (url.endsWith(apiUrl('channels/ch_feishu_i18n/test')) && method === 'POST') {
          return jsonResponse({
            ok: true,
            message: 'Connected to Odi 飞书助手',
            botIdentity: { botId: 'ou_bot', botName: 'Odi 飞书助手' },
          });
        }
        if (url.endsWith(apiUrl('channels/ch_discord_i18n/test')) && method === 'POST') {
          return jsonResponse({
            ok: true,
            message: 'Connected as @odi_dc',
            botIdentity: { botId: '999', botUsername: 'odi_dc', botName: 'Odi DC' },
          });
        }
        if (url.endsWith(apiUrl('channels/test')) && method === 'POST') {
          return jsonResponse({
            ok: true,
            message: 'Connected to Acme Workspace as @odi_bot',
            botIdentity: { botId: 'U1', botUsername: 'odi_bot', botName: 'odi_bot', teamName: 'Acme Workspace' },
          });
        }
        return jsonResponse({});
      }),
    );

    await act(async () => {
      root.render(
        <I18nProvider initialLocale="zh-CN">
          <ChannelSettings />
        </I18nProvider>,
      );
    });
    await flushMicrotasks();

    const cards = Array.from(container.querySelectorAll('.om-channel-saved-card'));
    expect(cards).toHaveLength(3);

    const clickCardTest = async (cardIndex: number) => {
      const btn = Array.from(cards[cardIndex]!.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
        b.textContent?.includes('测试连接'),
      )!;
      expect(btn).toBeDefined();
      await act(async () => {
        btn.click();
      });
      await flushMicrotasks();
    };

    await clickCardTest(0);
    expect(document.body.textContent).toContain('已连接到 Acme Workspace（@odi_bot）');
    expect(document.body.textContent).not.toContain('Connected to Acme Workspace as @odi_bot');

    await clickCardTest(1);
    expect(document.body.textContent).toContain('已连接到 Odi 飞书助手');
    expect(document.body.textContent).not.toContain('Connected to Odi 飞书助手');

    await clickCardTest(2);
    expect(document.body.textContent).toContain('已连接（@odi_dc）');
    expect(document.body.textContent).not.toContain('Connected as @odi_dc');

    const slackCatalog = container.querySelector('.om-channel-catalog-card[data-platform="slack"]')!;
    await act(async () => {
      (slackCatalog.querySelector('button') as HTMLButtonElement).click();
    });
    const draftTestBtn = Array.from(container.querySelectorAll<HTMLButtonElement>('.om-channel-editor button')).find(
      (b) => b.textContent?.includes('测试连接'),
    )!;
    await act(async () => {
      draftTestBtn.click();
    });
    await flushMicrotasks();
    const feedbackBox = container.querySelector('.om-channel-feedback[data-tone="success"]');
    expect(feedbackBox?.textContent).toContain('已连接到 Acme Workspace（@odi_bot）');
    expect(feedbackBox?.textContent).not.toContain('Connected to Acme Workspace as @odi_bot');
  });
});
