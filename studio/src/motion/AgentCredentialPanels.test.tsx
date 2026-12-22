// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { MCP_STATUS_API, MCP_TOKENS_API } from '../../../shared/mcp-http';
import { TRIGGERS_API } from '../../../shared/triggers';
import { I18nProvider } from '../i18n/I18n';
import { setCachedCloudDisklessMode } from '../utils/cloudRuntime';
import { markHostedAccountSignedOut, resetAccountSummaryCacheForTest, syncHostedAccountAfterSignIn, useAccountSummary } from './AccountSettings';
import { dispatchPrivateAccountChanged } from './swrCache';
import { AgentAutomationCard } from './AgentAutomationCard';
import { AgentMcpTokensCard } from './AgentMcpTokensCard';

const request = vi.hoisted(() => vi.fn());
vi.mock('./gatewayClient', () => ({ gatewayRequest: request }));
vi.mock('./useProviderDirectory', () => ({ notifyProvidersChanged: vi.fn() }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
const first = { authenticated: true, user: { id: 'first' } };
const second = { authenticated: true, user: { id: 'second' } };

function Panels() {
  useAccountSummary({ eager: false });
  return <I18nProvider initialLocale="en">
    <AgentMcpTokensCard showToast={vi.fn()} />
    <AgentAutomationCard showToast={vi.fn()} />
  </I18nProvider>;
}

afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
  setCachedCloudDisklessMode(null);
  resetAccountSummaryCacheForTest();
  vi.unstubAllGlobals();
  request.mockReset();
});

async function update(summary: unknown) {
  request.mockResolvedValue(summary);
  await act(async () => dispatchPrivateAccountChanged(false));
}

async function mountPanels(ready = Promise.resolve(), cloud = true) {
  setCachedCloudDisklessMode(cloud);
  const summary = { id: 'client', label: 'Client', scope: 'write', prefix: 'test' };
  const trigger = { id: 'job', name: 'Job', kind: 'webhook', target: { kind: 'mcp-tool' }, runCount: 0 };
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (init?.method === 'POST') await ready;
    if (url === MCP_STATUS_API) return Response.json({ publicEndpoint: '/mcp', tokens: [summary] });
    if (url === MCP_TOKENS_API) return Response.json({ summary, configs: { streamableHttpJson: 'fixture-json' } });
    if (url === TRIGGERS_API) return Response.json(init?.method === 'POST'
      ? { trigger, webhookSecret: 'fixture-hook' } : { triggers: [trigger] });
    return Response.json({ batches: [] });
  });
  root = createRoot(document.body.appendChild(document.createElement('div')));
  await act(async () => root.render(<Panels />));
  await update(cloud ? first : { state: 'signed-in', user: { email: 'a@example.test' } });
  const kind = document.querySelector<HTMLButtonElement>('[aria-label="Trigger kind"]')!;
  await act(async () => kind.click());
  const webhook = [...document.querySelectorAll<HTMLElement>('[role=option]')].find(option => option.textContent === 'Webhook');
  await act(async () => webhook!.click());
  await act(async () => {
    for (const button of document.querySelectorAll('button')) {
      if (['Issue MCP token', 'Create trigger'].includes(button.textContent.trim())) button.click();
    }
  });
}

function expectPanels(visible: boolean) {
  expect(document.body.textContent?.includes('fixture-json')).toBe(visible);
  expect(document.body.textContent?.includes('fixture-hook')).toBe(visible);
  expect(document.body.textContent?.includes('Copy MCP JSON')).toBe(visible);
  expect(document.body.textContent?.includes('Copy Claude CLI')).toBe(visible);
  expect(document.querySelectorAll('.om-runtime-list strong')).toHaveLength(2);
}

it.each([second, { authenticated: false }])('resets only the one-time panels for a new account state %#', async summary => {
  await mountPanels();
  expectPanels(true);
  await update(summary);
  expectPanels(false);
  await update(first);
  expectPanels(false);
});

it('keeps the one-time panels during an account check and same-account sign-in', async () => {
  await mountPanels();
  act(() => markHostedAccountSignedOut(false));
  expectPanels(true);
  await update({});
  expectPanels(true);
  await update({ state: 'authorizing' });
  expectPanels(true);
  request.mockResolvedValue(first);
  await act(async () => { await syncHostedAccountAfterSignIn(); });
  expectPanels(true);
});

it('associates pending panel updates with their original account', async () => {
  const ready = Promise.withResolvers<void>();
  await mountPanels(ready.promise);
  await update(second);
  await act(async () => ready.resolve());
  expectPanels(false);
});

it('uses the local account email when the summary has no user ID', async () => {
  await mountPanels(Promise.resolve(), false);
  await update({ state: 'signed-in', user: { email: 'A@example.test' } });
  expectPanels(true);
  await update({ state: 'signed-in', user: { email: 'b@example.test' } });
  expectPanels(false);
});
