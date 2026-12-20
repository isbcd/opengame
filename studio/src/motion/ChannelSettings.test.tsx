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
  it('keeps channels out of the Settings sidebar because it is a top-level page', () => {
    const defaultSections = visibleSettingsCenterSections(true, true, false);
    expect(defaultSections.some(s => s.id === 'channels')).toBe(false);

    const activeSections = visibleSettingsCenterSections(true, true, false, { activeSection: 'channels' });
    expect(activeSections.some(s => s.id === 'channels')).toBe(false);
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

    const container = render(<ChannelSettings />);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    // Default landing opens directly into Personal Agent with clickable identity anchor & Connect channel action
    expect(container.querySelector('.om-pa-dot-orb')).toBeTruthy();
    expect(container.querySelector('.om-pa-identity-btn')?.textContent).toContain('Odi');
    const connectEntry = container.querySelector('.om-pa-top-ch-btn') as HTMLButtonElement | null;
    expect(connectEntry).toBeTruthy();

    // Jump into Channels hub
    await act(async () => { connectEntry!.click(); await Promise.resolve(); await Promise.resolve(); });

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
    window.history.replaceState(null, '', '/channels?tab=channels');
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
    await act(async () => {
      const pasteEvt = new Event('paste', { bubbles: true, cancelable: true }) as ClipboardEvent;
      Object.defineProperty(pasteEvt, 'clipboardData', {
        value: { getData: () => 'app_id: cli_test123456\napp_secret: secret_xyz987654' },
      });
      appIdInput.dispatchEvent(pasteEvt);
      await Promise.resolve();
    });
    expect(appIdInput.value).toBe('cli_test123456');
    expect(appSecretInput.value).toBe('secret_xyz987654');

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
});
