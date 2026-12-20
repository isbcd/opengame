// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../i18n/I18n';
import { visibleSettingsCenterSections } from './settingsMeta';
import { ChannelSettings } from './ChannelSettings';

let cleanup: (() => void) | null = null;
afterEach(() => {
  cleanup?.();
  cleanup = null;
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

describe('Standalone Channels route and colorful platform picker', () => {
  it('keeps channels and odi out of the Settings sidebar because they are top-level pages', () => {
    const defaultSections = visibleSettingsCenterSections(true, true, false);
    expect(defaultSections.some(s => s.id === 'channels')).toBe(false);
    expect(defaultSections.some(s => s.id === 'odi')).toBe(false);

    const activeChannels = visibleSettingsCenterSections(true, true, false, { activeSection: 'channels' });
    expect(activeChannels.some(s => s.id === 'channels')).toBe(false);
    const activeOdi = visibleSettingsCenterSections(true, true, false, { activeSection: 'odi' });
    expect(activeOdi.some(s => s.id === 'odi')).toBe(false);
  });

  it('renders platform picker, creates a channel, and runs the simulator', async () => {
    const mockChannel = {
      id: '11111111-1111-4111-8111-111111111111',
      workspaceId: '00000000-0000-4000-8000-000000000001',
      ownerId: '00000000-0000-4000-8000-000000000002',
      platform: 'telegram',
      name: 'My TG Bot',
      enabled: true,
      transport: 'polling',
      config: {
        accessPolicy: 'pairing',
        allowedSenders: [],
        groupRequireMention: true,
        paidGenerationPolicy: 'auto',
        allowWebDeploy: true,
        requireDeployApproval: false,
      },
      credentials: { configuredFields: ['botToken'], hints: { botToken: '••••1234' } },
      hasWebhookSecret: false,
      webhookUrl: 'https://app.example.com/cloud-api/channels/webhook/11111111-1111-4111-8111-111111111111',
      botIdentity: { botUsername: 'og_demo_bot' },
      status: 'connected',
      lastError: null,
      lastConnectedAt: new Date().toISOString(),
      lastEventAt: null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/simulate')) {
        return new Response(JSON.stringify({
          handled: true,
          command: 'help',
          replies: [{ title: 'Super Agent Channel Help', text: 'Send any message to invoke Super Agent.' }],
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.endsWith('/pairings/invite') && init?.method === 'POST') {
        return new Response(JSON.stringify({
          pairing: { id: 'p1', channelId: mockChannel.id, kind: 'collaborator_invite', code: 'ABCD1234', status: 'pending', expiresAt: new Date().toISOString(), createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() },
          joinCommand: '/join ABCD1234',
        }), { status: 201, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.includes('personal-agent')) {
        return new Response(JSON.stringify({
          profile: { name: 'Odi', activeWorkerChatId: null, compactedDigest: null, updatedAt: new Date().toISOString() },
          messages: [],
          memories: [],
          sessions: [],
          activities: [],
          limits: { userProfileMaxChars: 1500, workingMemoryMaxChars: 2500, userProfileUsedChars: 0, workingMemoryUsedChars: 0 },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.endsWith('/pairings')) {
        return new Response(JSON.stringify({ pairings: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response(JSON.stringify({
        channels: [mockChannel],
        platforms: [],
        webhookBaseUrl: 'https://app.example.com/cloud-api/channels/webhook',
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    });
    vi.stubGlobal('fetch', fetchMock);

    window.history.replaceState(null, '', '/odi');
    const container = render(<ChannelSettings />);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    // /odi opens directly into Personal Agent with clickable identity anchor & Connect channel action
    expect(container.querySelector('.om-pa-dot-orb')).toBeTruthy();
    expect(container.querySelector('.om-pa-identity-btn')?.textContent).toContain('Odi');
    const connectEntry = container.querySelector('.om-pa-top-ch-btn') as HTMLButtonElement | null;
    expect(connectEntry).toBeTruthy();

    // Jump into Channels hub without injecting ?tab=channels into the URL
    await act(async () => { connectEntry!.click(); await Promise.resolve(); await Promise.resolve(); });
    expect(window.location.search).toBe('');

    expect(container.textContent).toContain('Feishu / Lark');
    expect(container.textContent).toContain('Discord');
    expect(container.textContent).toContain('WeChat');
    expect(container.textContent).toContain('QQ');
    expect(container.textContent).toContain('Telegram');
    expect(container.textContent).toContain('Slack');
    expect(container.textContent).toContain('My TG Bot');
    expect(container.querySelectorAll('.om-channel-brand-img').length).toBeGreaterThanOrEqual(7);

    // Open simulator and click /help preset
    const simBtn = [...container.querySelectorAll('button')].find(b => b.textContent?.includes('Test & debug'));
    expect(simBtn).toBeTruthy();
    await act(async () => { simBtn!.click(); });

    const helpPreset = [...container.querySelectorAll('button')].find(b => b.textContent?.trim() === '/help');
    expect(helpPreset).toBeTruthy();
    await act(async () => { helpPreset!.click(); await Promise.resolve(); await Promise.resolve(); });
    expect(container.textContent).toContain('Super Agent Channel Help');

    // Return back to Personal Agent
    const backBtn = [...container.querySelectorAll('button')].find(b => b.textContent?.includes('Odi'));
    expect(backBtn).toBeTruthy();
    await act(async () => { backBtn!.click(); await Promise.resolve(); });
    expect(container.querySelector('.om-pa-dot-orb')).toBeTruthy();
  });

  it('shows Feishu 30s quick setup with Smart Paste & Verify & Connect, and auto-generates WeChat QR', async () => {
    window.history.replaceState(null, '', '/channels');
    const calls: Array<{ url: string; method: string; body?: string }> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = init?.method ?? 'GET';
      const body = typeof init?.body === 'string' ? init.body : undefined;
      calls.push({ url, method, body });
      if (url.endsWith('/cloud-api/channels') && method === 'GET') {
        return new Response(JSON.stringify({ channels: [] }), { status: 200 });
      }
      if (url.endsWith('/cloud-api/channels/test') && method === 'POST') {
        return new Response(JSON.stringify({ ok: true, botIdentity: { botName: 'Odi Feishu Bot' }, message: 'Connected!' }), { status: 200 });
      }
      if (url.endsWith('/cloud-api/channels') && method === 'POST') {
        return new Response(JSON.stringify({
          channel: {
            id: 'ch-feishu-new',
            platform: 'feishu',
            name: 'Feishu / Lark',
            enabled: true,
            transport: 'websocket',
            config: {
              accessPolicy: 'pairing',
              autoClaimOwner: true,
              allowedSenders: [],
              collaboratorSenders: [],
              groupRequireMention: true,
              paidGenerationPolicy: 'auto',
              allowWebDeploy: true,
              requireDeployApproval: false,
              domain: 'feishu',
            },
            credentials: { configured: true, hints: { appId: 'cli_****12' } },
            botIdentity: { botName: 'Odi Feishu Bot' },
            status: 'connected',
            lastError: null,
            lastConnectedAt: new Date().toISOString(),
            lastEventAt: null,
            webhookUrl: 'https://example.com/hook',
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          },
        }), { status: 200 });
      }
      if (url.endsWith('/cloud-api/channels/wechat/qr') && method === 'POST') {
        return new Response(JSON.stringify({
          session: {
            sessionId: 'qr-1',
            qrcodeSvg: '<svg data-testid="mock-qr" viewBox="0 0 10 10"></svg>',
            status: 'wait',
            expiresInSec: 120,
          },
        }), { status: 200 });
      }
      if (url.includes('/cloud-api/channels/wechat/qr/') && method === 'GET') {
        return new Response(JSON.stringify({ status: 'wait' }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const container = render(<ChannelSettings />);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    // Click Feishu / Lark tile
    const feishuTile = [...container.querySelectorAll('.om-channel-tile')].find(el => el.getAttribute('data-platform') === 'feishu') as HTMLElement;
    expect(feishuTile).toBeTruthy();
    await act(async () => { feishuTile.click(); await Promise.resolve(); });
    expect(container.textContent).toContain('Set up your Feishu app (30s)');
    expect(container.textContent).toContain('Open Feishu Console');
    expect(container.textContent).toContain('Copy permissions JSON');

    // Smart Paste into App ID fills both App ID and App Secret
    const appIdInput = container.querySelector('#om-ch-appId') as HTMLInputElement;
    const appSecretInput = container.querySelector('#om-ch-appSecret') as HTMLInputElement;
    expect(appIdInput).toBeTruthy();
    expect(appSecretInput).toBeTruthy();
    const sampleSecret = 'sec_' + '0'.repeat(12);
    await act(async () => {
      const pasteEvt = new Event('paste', { bubbles: true, cancelable: true }) as ClipboardEvent;
      Object.defineProperty(pasteEvt, 'clipboardData', {
        value: { getData: () => `app_id: cli_test123456\napp_secret: ${sampleSecret}` },
      });
      appIdInput.dispatchEvent(pasteEvt);
      await Promise.resolve();
    });
    expect(appIdInput.value).toBe('cli_test123456');
    expect(appSecretInput.value).toBe(sampleSecret);

    // Verify & Connect tests then saves
    const verifyBtn = [...container.querySelectorAll('button')].find(b => b.textContent?.includes('Verify & Connect'));
    expect(verifyBtn).toBeTruthy();
    await act(async () => { verifyBtn!.click(); await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
    expect(calls.some(c => c.url.endsWith('/cloud-api/channels/test') && c.method === 'POST')).toBe(true);
    expect(calls.some(c => c.url.endsWith('/cloud-api/channels') && c.method === 'POST')).toBe(true);

    // Click WeChat tile triggers instant auto-QR
    const wechatTile = [...container.querySelectorAll('.om-channel-tile')].find(el => el.getAttribute('data-platform') === 'wechat') as HTMLElement;
    expect(wechatTile).toBeTruthy();
    await act(async () => { wechatTile.click(); await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
    expect(calls.some(c => c.url.endsWith('/cloud-api/channels/wechat/qr') && c.method === 'POST')).toBe(true);
    expect(container.querySelector('[data-testid="mock-qr"]')).toBeTruthy();
  });

  it('shows timestamps, honest WeChat iLink delivery status, and opens Odi for personal-agent sessions', async () => {
    window.history.replaceState(null, '', '/channels');
    const wechatChannel = {
      id: '22222222-2222-4222-8222-222222222222',
      workspaceId: '00000000-0000-4000-8000-000000000001',
      ownerId: '00000000-0000-4000-8000-000000000002',
      platform: 'wechat',
      name: 'WeChat',
      enabled: true,
      transport: 'polling',
      config: {
        wechatMode: 'ilink',
        accessPolicy: 'pairing',
        autoClaimOwner: true,
        routingMode: 'personal_agent',
        allowedSenders: ['owner_wx'],
        groupRequireMention: true,
        paidGenerationPolicy: 'auto',
        allowWebDeploy: true,
        requireDeployApproval: false,
      },
      credentials: { configuredFields: [], hints: {} },
      hasWebhookSecret: false,
      webhookUrl: 'https://app.example.com/cloud-api/channels/webhook/22222222-2222-4222-8222-222222222222',
      botIdentity: { botId: 'bot_1', botName: 'WeChat' },
      status: 'connected',
      lastError: null,
      lastConnectedAt: '2026-12-20T10:12:59.691Z',
      lastEventAt: '2026-12-20T10:13:18.041Z',
      createdAt: '2026-12-20T10:12:59.688Z',
      updatedAt: '2026-12-20T10:12:59.688Z',
    };
    const sessionTime = '2026-12-20T10:13:24.516Z';
    const msgTimes = {
      inbound: '2026-12-20T10:13:18.042Z',
      accepted: '2026-12-20T10:13:24.516Z',
      legacySent: '2026-12-20T10:13:26.856Z',
      failed: '2026-12-20T10:13:28.000Z',
    };

    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/sessions')) {
        return new Response(JSON.stringify({
          sessions: [{
            channelId: wechatChannel.id,
            externalThreadKey: 'owner_wx@im.wechat',
            externalChatId: 'owner_wx@im.wechat',
            externalSenderId: 'owner_wx@im.wechat',
            externalSenderName: null,
            superAgentChatId: 'personal-agent',
            contextMeta: { hasContextToken: true, routingMode: 'personal_agent' },
            lastMessageAt: sessionTime,
            createdAt: sessionTime,
            updatedAt: sessionTime,
          }],
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.endsWith('/messages')) {
        return new Response(JSON.stringify({
          messages: [
            {
              id: 'm1', channelId: wechatChannel.id, externalEventId: 'e1', direction: 'inbound',
              externalChatId: 'owner_wx@im.wechat', externalSenderId: 'owner_wx@im.wechat', superAgentChatId: null,
              summary: '你好', status: 'received', error: null, createdAt: msgTimes.inbound,
            },
            {
              id: 'm2', channelId: wechatChannel.id, externalEventId: null, direction: 'outbound',
              externalChatId: 'owner_wx@im.wechat', externalSenderId: 'owner_wx@im.wechat', superAgentChatId: 'worker_1',
              summary: '你好呀，我是 Odi', status: 'accepted', error: null, createdAt: msgTimes.accepted,
            },
            {
              id: 'm3', channelId: wechatChannel.id, externalEventId: null, direction: 'outbound',
              externalChatId: 'owner_wx@im.wechat', externalSenderId: 'owner_wx@im.wechat', superAgentChatId: 'worker_1',
              summary: '历史记录问候', status: 'sent', error: null, createdAt: msgTimes.legacySent,
            },
            {
              id: 'm4', channelId: wechatChannel.id, externalEventId: null, direction: 'outbound',
              externalChatId: 'owner_wx@im.wechat', externalSenderId: 'owner_wx@im.wechat', superAgentChatId: 'worker_1',
              summary: '失败回复', status: 'failed', error: 'WeChat sendmessage rejected (ret=-2: bad payload)', createdAt: msgTimes.failed,
            },
          ],
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (url.includes('personal-agent')) {
        return new Response(JSON.stringify({
          profile: { name: 'Odi', activeWorkerChatId: null, compactedDigest: null, updatedAt: sessionTime },
          messages: [],
          memories: [],
          sessions: [],
          activities: [],
          limits: { userProfileMaxChars: 1500, workingMemoryMaxChars: 2500, userProfileUsedChars: 0, workingMemoryUsedChars: 0 },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response(JSON.stringify({
        channels: [wechatChannel],
        platforms: [],
        webhookBaseUrl: 'https://app.example.com/cloud-api/channels/webhook',
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    });
    vi.stubGlobal('fetch', fetchMock);

    const onNavigateView = vi.fn();
    const container = render(<ChannelSettings view="channels" onNavigateView={onNavigateView} />);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    const activityBtn = [...container.querySelectorAll('button')].find(b => b.textContent?.includes('Sessions & activity'));
    expect(activityBtn).toBeTruthy();
    await act(async () => { activityBtn!.click(); await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });

    // Timestamps rendered via title attribute and visible text
    expect(container.querySelector(`[title="${sessionTime}"]`)).toBeTruthy();
    expect(container.querySelector(`[title="${msgTimes.inbound}"]`)).toBeTruthy();
    expect(container.querySelector(`[title="${msgTimes.accepted}"]`)).toBeTruthy();
    expect(container.querySelector(`[title="${msgTimes.legacySent}"]`)).toBeTruthy();
    expect(container.querySelector(`[title="${msgTimes.failed}"]`)).toBeTruthy();

    // Both accepted and legacy WeChat iLink sent rows clearly show API acceptance (delivery unconfirmed)
    const acceptedCount = (container.textContent?.match(/API accepted \(delivery unconfirmed\)/g) ?? []).length;
    expect(acceptedCount).toBe(2);
    expect(container.textContent).toContain('ret=-2: bad payload');

    // Clicking Open conversation on personal-agent session navigates to /odi instead of /channels or /agent/personal-agent
    const openLink = [...container.querySelectorAll('a')].find(a => a.textContent?.includes('Open conversation')) as HTMLAnchorElement | undefined;
    expect(openLink).toBeTruthy();
    expect(openLink?.getAttribute('href')).toBe('/odi');
    await act(async () => { openLink!.click(); await Promise.resolve(); await Promise.resolve(); });
    expect(onNavigateView).toHaveBeenCalledWith('personal-agent');
    expect(window.location.search).toBe('');
  });
});
