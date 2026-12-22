// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { MCP_STATUS_API, MCP_TOKENS_API } from '../../../shared/mcp-http';
import { TRIGGERS_API } from '../../../shared/triggers';
import { I18nProvider } from '../i18n/I18n';
import { setCachedCloudDisklessMode } from '../utils/cloudRuntime';
import { markHostedAccountSignedOut, resetAccountSummaryCacheForTest, syncHostedAccountAfterSignIn, useAccountSummary } from './AccountSettings';
import { AgentRuntimeSettings } from './AgentRuntimeSettings';
import { hasConfirmedAccount, useAccountDeparture } from './confirmedAccount';
import { dispatchPrivateAccountChanged } from './swrCache';

const hooks = vi.hoisted(() => ({
  request: vi.fn(), silent: vi.fn(), scopeCleared: () => {},
}));
vi.mock('./gatewayClient', () => ({ gatewayRequest: hooks.request }));
vi.mock('./useProviderDirectory', () => ({ notifyProvidersChanged: vi.fn() }));
vi.mock('./odSilentSignIn', async original => ({
  ...await original<typeof import('./odSilentSignIn')>(), startOdSilentSignInIfEligible: hooks.silent,
}));
vi.mock('./swrCache', async original => ({
  ...await original<typeof import('./swrCache')>(),
  subscribeRemoteAccountChange: (listener: (state: 'scope-cleared') => void) => {
    hooks.scopeCleared = () => listener('scope-cleared');
    return () => {};
  },
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
const first = { authenticated: true, user: { id: 'first' } };
const second = { authenticated: true, user: { id: 'second' } };
const toast = vi.fn(), refresh = vi.fn();

function Panels() {
  useAccountSummary({ eager: false });
  const departure = useAccountDeparture();
  return <I18nProvider initialLocale="en">
    <output>{departure ?? 'guest'}</output>
    <AgentRuntimeSettings
      directory={{ deploymentMode: 'cloud', publicOrigin: location.origin, localDirectAvailable: false, defaultRuntimeId: null, runtimes: [], tokens: [] }}
      onRefresh={refresh}
      showToast={toast}
    />
  </I18nProvider>;
}

afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
  setCachedCloudDisklessMode(null);
  resetAccountSummaryCacheForTest();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

async function update(summary: unknown) {
  hooks.request.mockResolvedValue(summary);
  await act(async () => dispatchPrivateAccountChanged(false));
}

async function mountPanels({ ready = Promise.resolve(), local, fail = false }: {
  ready?: Promise<void>; local?: { name?: string; email?: string }; fail?: boolean;
} = {}) {
  setCachedCloudDisklessMode(!local);
  const summary = { id: 'client', label: 'Client', scope: 'write', prefix: 'test' };
  const trigger = { id: 'job', name: 'Job', kind: 'webhook', target: { kind: 'mcp-tool' }, runCount: 0 };
  let issued = false, scheduled = false;
  const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === 'POST') {
      await ready;
      if (fail) return Response.json({}, { status: 403 });
    }
    if (url === MCP_STATUS_API) return Response.json({ publicEndpoint: '/mcp', tokens: issued ? [summary] : [] });
    if (url === MCP_TOKENS_API) {
      issued = true;
      return Response.json({ summary, configs: { streamableHttpJson: 'fixture-json' } });
    }
    if (url === TRIGGERS_API && init?.method === 'POST') {
      scheduled = true;
      return Response.json({ trigger, webhookSecret: 'fixture-hook' });
    }
    if (url === TRIGGERS_API) return Response.json({ triggers: scheduled ? [trigger] : [] });
    return Response.json({ batches: [] });
  });
  vi.stubGlobal('fetch', fetcher);
  root = createRoot(document.body.appendChild(document.createElement('div')));
  await act(async () => root.render(<Panels />));
  await update(local ? { state: 'signed-in', user: local } : first);
  hooks.request.mockImplementationOnce(async () => {
    await ready;
    if (fail) throw new Error('Unavailable');
    return { curlCommand: 'fixture-command', scriptUrl: '/fixture.mjs' };
  });
  const kind = document.querySelector<HTMLButtonElement>('[aria-label="Trigger kind"]')!;
  await act(async () => kind.click());
  const webhook = [...document.querySelectorAll<HTMLElement>('[role=option]')].find(option => option.textContent === 'Webhook');
  await act(async () => webhook!.click());
  await act(async () => {
    for (const button of document.querySelectorAll('button')) {
      if (['Issue MCP token', 'Create trigger', 'Get connect command'].includes(button.textContent.trim())) button.click();
    }
  });
  return fetcher;
}

function expectPanels(visible: boolean) {
  for (const label of ['fixture-json', 'fixture-hook', 'fixture-command', 'Copy command', 'Copy MCP JSON', 'Copy Claude CLI']) {
    expect(document.body.textContent?.includes(label), label).toBe(visible);
  }
  expect(Boolean(document.querySelector('a[download]'))).toBe(visible);
}

function expectScope(value: number | 'guest') {
  expect(document.querySelector('output')?.textContent).toBe(String(value));
  expect(hasConfirmedAccount()).toBe(value !== 'guest');
}

it.each([
  ['guest summary', { authenticated: false }, 'guest', false],
  ['new identity', second, 1, false],
  ['new workspace', { ...first, activeWorkspace: { id: 'other' } }, 1, true],
] as const)('applies the confirmed scope for a %s', async (_label, summary, scope, visible) => {
  await mountPanels();
  expectPanels(true);
  expectScope(0);
  await update(summary);
  expectScope(scope);
  expectPanels(visible);
  expect(document.querySelectorAll('.om-runtime-list strong')).toHaveLength(2);
});

it('coordinates explicit session completion', async () => {
  await mountPanels();
  act(() => markHostedAccountSignedOut());
  expectScope('guest');
  expectPanels(false);
  await update(first);
  expectPanels(false);
});

it.each([false, true])('coordinates HTTP 401 handling with retry set to %s', async retry => {
  await mountPanels();
  if (retry) {
    hooks.silent.mockResolvedValueOnce(true);
    hooks.request.mockResolvedValueOnce({ authenticated: false });
  }
  hooks.request.mockRejectedValueOnce(Object.assign(new Error('Unauthorized'), { status: 401 }));
  await act(async () => dispatchPrivateAccountChanged(false));
  expectScope('guest');
  expectPanels(false);
});

it('distinguishes a pending scope notice from a confirmed session change', async () => {
  await mountPanels();
  act(() => hooks.scopeCleared());
  expectScope(0);
  expectPanels(true);
  await update({});
  await update({ state: 'authorizing' });
  expectScope(0);
  expectPanels(true);
  hooks.request.mockResolvedValue(first);
  await act(async () => { await syncHostedAccountAfterSignIn(); });
  expectScope(0);
  expectPanels(true);
});

it.each([false, true])('scopes completion effects to the initiating session (failure %s)', async fail => {
  const events = vi.spyOn(window, 'dispatchEvent');
  const ready = Promise.withResolvers<void>();
  const fetcher = await mountPanels({ ready: ready.promise, fail });
  await update(second);
  const inputs = ['Computer name', 'MCP token label', 'Trigger name'].map(label =>
    document.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)!);
  await act(async () => {
    for (const field of inputs) {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, 'Draft');
      field.dispatchEvent(new Event('input', { bubbles: true }));
    }
  });
  fetcher.mockClear();
  await act(async () => ready.resolve());
  expectPanels(false);
  expect(inputs.map(field => field.value)).toEqual(['Draft', 'Draft', 'Draft']);
  expect(toast).not.toHaveBeenCalled();
  expect(refresh).not.toHaveBeenCalled();
  expect(events.mock.calls.filter(([event]) => event.type === 'motion:runtimes-changed')).toHaveLength(0);
  expect(fetcher).not.toHaveBeenCalled();
});

it('refreshes the directory and summaries for accepted results', async () => {
  const events = vi.spyOn(window, 'dispatchEvent');
  const ready = Promise.withResolvers<void>();
  await mountPanels({ ready: ready.promise });
  await update(first);
  await act(async () => ready.resolve());
  expectPanels(true);
  expect(refresh).toHaveBeenCalledOnce();
  expect(events.mock.calls.filter(([event]) => event.type === 'motion:runtimes-changed')).toHaveLength(1);
  expect(toast).toHaveBeenCalledTimes(3);
  expect([...document.querySelectorAll('.om-runtime-list strong')].map(row => row.textContent)).toEqual(['Client', 'Job']);
});

it('applies confirmed local session expiry to completed operations', async () => {
  const local = { email: 'a@example.test' };
  await mountPanels({ local });
  expectPanels(true);
  await update({ state: 'reauth-required', user: local });
  expectPanels(false);
});

it('applies confirmed local session expiry to pending operations', async () => {
  const local = { email: 'a@example.test' };
  const ready = Promise.withResolvers<void>();
  const fetcher = await mountPanels({ local, ready: ready.promise });
  await update({ state: 'reauth-required', user: local });
  fetcher.mockClear();
  await act(async () => ready.resolve());
  expectPanels(false);
  expect(toast).not.toHaveBeenCalled();
  expect(refresh).not.toHaveBeenCalled();
  expect(fetcher).not.toHaveBeenCalled();
});

it('preserves the local session when an account query fails', async () => {
  await mountPanels({ local: { email: 'a@example.test' } });
  hooks.request.mockRejectedValueOnce(new Error('Unavailable'));
  await act(async () => dispatchPrivateAccountChanged(false));
  expectPanels(true);
});

it('preserves the local session during authorization', async () => {
  await mountPanels({ local: { email: 'a@example.test' } });
  await update({ state: 'authorizing' });
  expectPanels(true);
});

it('normalizes local email identifiers', async () => {
  await mountPanels({ local: { email: 'a@example.test' } });
  await update({ state: 'signed-in', user: { email: 'A@example.test' } });
  expectPanels(true);
  await update({ state: 'signed-in', user: { email: 'b@example.test' } });
  expectPanels(false);
});

it('tracks local session completion independently of profile details', async () => {
  await mountPanels({ local: { name: 'Initial' } });
  await update({ state: 'signed-in', user: { name: 'Updated' } });
  expectPanels(true);
  await update({ state: 'signed-out' });
  expectPanels(false);
});

it('accepts additional local profile details', async () => {
  await mountPanels({ local: {} });
  await update({ state: 'signed-in', user: { email: 'profile@example.test' } });
  expectPanels(true);
});
