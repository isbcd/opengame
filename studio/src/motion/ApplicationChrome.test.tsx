// @vitest-environment happy-dom
import React, { act } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanupMounted, mountHost } from '../components/ui/mountHost.testHelpers';
import { I18nProvider, LOCALE_STORAGE_KEY } from '../i18n/I18n';
import { readStudioUiPreferences } from '../utils/studioUiPreferences';
import { ApplicationAccountMenu } from './ApplicationChrome';
import { BLACK_FRIDAY_ENDS_AT, BLACK_FRIDAY_STARTS_AT } from './campaignAttribution';
import { SettingsCenter } from './SettingsCenter';
import { SOURCE_UPDATE_COMMAND, SourceUpdateNotice } from './SourceUpdateNotice';
import { gatewayRequest } from './gatewayClient';

vi.mock('./WorkspaceFrame', () => ({ useWorkspaceChrome: () => ({ openHome: vi.fn(), openLibrary: vi.fn(), switchingDisabled: false, navigationCollapsed: false }) }));
const accountMock = vi.hoisted(() => ({ account: null as unknown }));
vi.mock('./AccountSettings', () => ({ useAccountSummary: () => ({ account: accountMock.account, refresh: async () => {} }), AccountSettings: () => null }));
vi.mock('./ModelSwitcher', () => ({ ModelSwitcher: () => null }));
vi.mock('./GitHubLink', () => ({ GitHubLink: () => null }));
vi.mock('./gatewayClient', () => ({ gatewayRequest: vi.fn(async () => ({ version: 'test' })) }));
const checkoutMock = vi.hoisted(() => ({ mark: vi.fn(), hook: vi.fn() }));
vi.mock('./entitlementAttribution', async importOriginal => ({
  ...(await importOriginal<typeof import('./entitlementAttribution')>()),
  useCheckoutReturnRefresh: (...args: unknown[]) => { checkoutMock.hook(...args); return checkoutMock.mark; },
}));

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  vi.mocked(gatewayRequest).mockReset();
  vi.mocked(gatewayRequest).mockImplementation(async () => ({ version: 'test' }));
  history.replaceState(null, '', '/');
});
afterEach(() => {
  cleanupMounted();
  accountMock.account = null;
  delete document.documentElement.dataset.theme;
  delete document.documentElement.dataset.themePreference;
});
const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
const click = async (element: Element | null) => { expect(element).not.toBeNull(); act(() => (element as HTMLElement).click()); await settle(); };

it('switches the shared locale from the account submenu and keeps settings in sync', async () => {
  mountHost(<I18nProvider initialLocale="en"><ApplicationAccountMenu settings="general" openSettings={() => {}} /><SettingsCenter section="general" onSection={() => {}} openConnections={() => {}} /></I18nProvider>);
  await click(document.querySelector('[aria-label="Account menu"]'));
  const language = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(item => item.textContent?.includes('Language'))!;
  act(() => { language.focus(); language.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })); });
  await settle();
  expect(document.querySelector('[role="menu"][aria-label="Language"]')).not.toBeNull();
  await click([...document.querySelectorAll('[role="menuitemradio"]')].find(item => item.textContent === '简体中文')!);
  expect(localStorage.getItem(LOCALE_STORAGE_KEY)).toBe('zh-CN');
  expect(document.documentElement.lang).toBe('zh-CN');
  expect(document.querySelector('.om-preference-control')?.textContent).toContain('简体中文');
  expect(document.querySelector('.om-settings-main')?.getAttribute('aria-label')).toBe('通用');
  await click(document.querySelector('[aria-label="账户菜单"]'));
  const translatedLanguage = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(item => item.textContent?.includes('语言'))!;
  await click(translatedLanguage);
  expect(document.querySelector('[role="menuitemradio"][aria-checked="true"]')?.textContent).toBe('简体中文');
});

it('uses the same direct GitHub destinations in the account menu and settings resources', async () => {
  mountHost(<I18nProvider initialLocale="en"><ApplicationAccountMenu settings="help" openSettings={() => {}} /><SettingsCenter section="help" onSection={() => {}} openConnections={() => {}} /></I18nProvider>);
  await settle();
  await click(document.querySelector('[aria-label="Account menu"]'));
  for (const [label, href] of [["What's new", 'https://github.com/nexu-io/openmotion/releases'], ['Feedback', 'https://github.com/nexu-io/openmotion/issues/new/choose']]) {
    const links = [...document.querySelectorAll<HTMLAnchorElement>('a')].filter(link => link.textContent === label);
    expect(links).toHaveLength(2);
    expect(links.every(link => link.href === href && link.target === '_blank' && link.rel.includes('noopener'))).toBe(true);
    expect(links.some(link => link.getAttribute('role') === 'menuitem')).toBe(true);
    expect(links.some(link => link.closest('.om-settings-main'))).toBe(true);
  }
});

it('switches the theme from the appearance submenu without navigating to settings', async () => {
  const openSettings = vi.fn();
  mountHost(<I18nProvider initialLocale="en"><ApplicationAccountMenu settings={null} openSettings={openSettings} /></I18nProvider>);
  const avatar = document.querySelector('[aria-label="Account menu"]');
  const appearance = () => document.querySelector<HTMLElement>('.om-account-menu [role="menuitem"][aria-haspopup="menu"] .om-menu-label')!
    .closest<HTMLElement>('[role="menuitem"]')!;
  const submenu = () => document.querySelector('[role="menu"][aria-label="Appearance"]');
  const light = () => [...submenu()!.querySelectorAll('[role="menuitemradio"]')].find(item => item.textContent === 'Light')!;

  await click(avatar);
  expect(appearance().textContent).toBe('AppearanceDark');
  act(() => {
    appearance().focus();
    appearance().dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
  });
  await settle();
  expect(submenu()?.querySelector('[aria-checked="true"]')?.textContent).toBe('Dark');
  expect([...submenu()!.querySelectorAll('[role="menuitemradio"]')].map(item => item.textContent)).toEqual(['Light', 'Dark', 'System']);
  await click(light());

  expect(openSettings).not.toHaveBeenCalled();
  expect(document.documentElement.dataset.theme).toBe('paper');
  expect(readStudioUiPreferences().theme).toBe('light');
  await click(avatar);
  expect(appearance().textContent).toBe('AppearanceLight');
  await click(appearance());
  expect(light().getAttribute('aria-checked')).toBe('true');
});

it('shows SourceUpdateNotice when /api/update/status reports an update, applies it, copies command, and dismisses per commit', async () => {
  const onNotify = vi.fn();
  const writeText = vi.fn(async () => {});
  const originalClipboard = navigator.clipboard;
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText },
  });

  vi.mocked(gatewayRequest).mockImplementation(async (path: string, method?: string) => {
    if (path === 'update/status?automatic=1') {
      return {
        status: 'update_available',
        checked: true,
        updateAvailable: true,
        currentCommit: '1111111abcdef',
        remoteCommit: '2222222fedcba',
      };
    }
    if (path === 'update/apply' && method === 'POST') {
      return {
        status: 'updated',
        updated: true,
        restartRequired: true,
        previousCommit: '1111111abcdef',
        currentCommit: '2222222fedcba',
      };
    }
    return { version: 'test' };
  });

  try {
    mountHost(
      <I18nProvider initialLocale="en">
        <SourceUpdateNotice onNotify={onNotify} />
      </I18nProvider>,
    );
    await settle();

    expect(gatewayRequest).toHaveBeenCalledWith('update/status?automatic=1');
    const notice = document.querySelector<HTMLElement>('.om-header-update-notice');
    expect(notice).not.toBeNull();
    expect(notice?.textContent).toContain('Update available');
    // Registered ri-arrow-up-line glyph (must not fall back to ri-question-line)
    expect(notice?.querySelector('.om-header-update-icon path')?.getAttribute('d')).toContain('M13.0001 7.82843V20');

    // Copy update command button copies `npm run update`
    await click(notice!.querySelector('button[aria-label="Copy update command"]'));
    expect(writeText).toHaveBeenCalledWith(SOURCE_UPDATE_COMMAND);
    expect(onNotify).toHaveBeenCalledWith(`Copied update command: ${SOURCE_UPDATE_COMMAND}`, 'info');

    // Click Update -> calls POST update/apply and transitions to Restart to apply
    await click(notice!.querySelector('button.om-header-update-action'));
    expect(gatewayRequest).toHaveBeenCalledWith('update/apply', 'POST');
    expect(notice?.getAttribute('data-phase')).toBe('applied');
    expect(notice?.textContent).toContain('Restart to apply');
    expect(onNotify).toHaveBeenCalledTimes(1);

    // Dismissing stores remoteCommit in sessionStorage so remount stays quiet for the same commit
    await click(notice!.querySelector('button[aria-label="Dismiss"]'));
    expect(document.querySelector('.om-header-update-notice')).toBeNull();

    cleanupMounted();
    mountHost(
      <I18nProvider initialLocale="en">
        <SourceUpdateNotice onNotify={onNotify} />
      </I18nProvider>,
    );
    await settle();
    expect(document.querySelector('.om-header-update-notice')).toBeNull();
  } finally {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: originalClipboard,
    });
  }
});

it('keeps SourceUpdateNotice hidden when local checkout is already up to date or auto-update is disabled', async () => {
  vi.mocked(gatewayRequest).mockImplementation(async (path: string) => {
    if (path === 'update/status?automatic=1') {
      return { status: 'up_to_date', checked: true, updateAvailable: false };
    }
    return { version: 'test' };
  });

  mountHost(
    <I18nProvider initialLocale="en">
      <SourceUpdateNotice />
    </I18nProvider>,
  );
  await settle();
  expect(document.querySelector('.om-header-update-notice')).toBeNull();

  cleanupMounted();
  vi.mocked(gatewayRequest).mockImplementation(async (path: string) => {
    if (path === 'update/status?automatic=1') {
      return { status: 'disabled', checked: false, updateAvailable: false, reason: 'disabled_by_env' };
    }
    return { version: 'test' };
  });
  mountHost(
    <I18nProvider initialLocale="en">
      <SourceUpdateNotice />
    </I18nProvider>,
  );
  await settle();
  expect(document.querySelector('.om-header-update-notice')).toBeNull();
});

it('re-shows SourceUpdateNotice on a new session when skipped_ttl reports differing cached commits, and stays hidden when commits match', async () => {
  vi.mocked(gatewayRequest).mockImplementation(async (path: string) => {
    if (path === 'update/status?automatic=1') {
      return {
        status: 'skipped_ttl',
        checked: false,
        updateAvailable: false,
        currentCommit: 'aaaa111',
        remoteCommit: 'bbbb222',
      };
    }
    return { version: 'test' };
  });

  mountHost(
    <I18nProvider initialLocale="en">
      <SourceUpdateNotice />
    </I18nProvider>,
  );
  await settle();
  expect(document.querySelector('.om-header-update-notice')?.textContent).toContain('Update available');

  // Matching cached commits under skipped_ttl remain hidden.
  cleanupMounted();
  vi.mocked(gatewayRequest).mockImplementation(async (path: string) => {
    if (path === 'update/status?automatic=1') {
      return {
        status: 'skipped_ttl',
        checked: false,
        updateAvailable: false,
        currentCommit: 'bbbb222',
        remoteCommit: 'bbbb222',
      };
    }
    return { version: 'test' };
  });
  mountHost(
    <I18nProvider initialLocale="en">
      <SourceUpdateNotice />
    </I18nProvider>,
  );
  await settle();
  expect(document.querySelector('.om-header-update-notice')).toBeNull();
});

it('shows Restart to apply when background update already updated disk HEAD, and shows busy toast on deferred_busy apply', async () => {
  const onNotify = vi.fn();
  vi.mocked(gatewayRequest).mockImplementation(async (path: string, method?: string) => {
    if (path === 'update/status?automatic=1') {
      return {
        status: 'up_to_date',
        checked: false,
        updateAvailable: false,
        restartRequired: true,
        runningCommit: '1111111aaaa',
        currentCommit: '2222222bbbb',
      };
    }
    return { version: 'test' };
  });

  mountHost(
    <I18nProvider initialLocale="en">
      <SourceUpdateNotice onNotify={onNotify} />
    </I18nProvider>,
  );
  await settle();
  const restartNotice = document.querySelector<HTMLElement>('.om-header-update-notice');
  expect(restartNotice).not.toBeNull();
  expect(restartNotice?.getAttribute('data-phase')).toBe('applied');
  expect(restartNotice?.textContent).toContain('Restart to apply');
  expect(restartNotice?.querySelector('button.om-header-update-action')).toBeNull();

  // Clicking Update while active work is running notifies cleanly with deferred_busy message
  cleanupMounted();
  vi.mocked(gatewayRequest).mockImplementation(async (path: string, method?: string) => {
    if (path === 'update/status?automatic=1') {
      return {
        status: 'update_available',
        checked: true,
        updateAvailable: true,
        currentCommit: '1111111aaaa',
        remoteCommit: '3333333cccc',
      };
    }
    if (path === 'update/apply' && method === 'POST') {
      return { status: 'deferred_busy', updated: false, restartRequired: false };
    }
    return { version: 'test' };
  });
  mountHost(
    <I18nProvider initialLocale="en">
      <SourceUpdateNotice onNotify={onNotify} />
    </I18nProvider>,
  );
  await settle();
  await click(document.querySelector('button.om-header-update-action'));
  expect(onNotify).toHaveBeenCalledWith(
    'An active task is still running. Wait for it to finish, then try updating again.',
    'info',
  );
  expect(document.querySelector<HTMLElement>('.om-header-update-notice')?.getAttribute('data-phase')).toBe('idle');
});

it('keeps a dismissed Restart to apply notice hidden after reload until a newer commit lands', async () => {
  let liveHead = '2222222bbbb';
  vi.mocked(gatewayRequest).mockImplementation(async (path: string) => {
    if (path === 'update/status?automatic=1') {
      return {
        status: 'up_to_date',
        checked: false,
        updateAvailable: false,
        restartRequired: true,
        runningCommit: '1111111aaaa',
        currentCommit: liveHead,
      };
    }
    return { version: 'test' };
  });
  const mount = async () => {
    cleanupMounted();
    mountHost(
      <I18nProvider initialLocale="en">
        <SourceUpdateNotice />
      </I18nProvider>,
    );
    await settle();
    return document.querySelector<HTMLElement>('.om-header-update-notice');
  };

  const notice = await mount();
  expect(notice?.getAttribute('data-phase')).toBe('applied');
  // The update is already on disk, so copying `npm run update` is no longer offered.
  expect(notice?.querySelector('button[aria-label="Copy update command"]')).toBeNull();
  await click(notice!.querySelector('button[aria-label="Dismiss"]'));
  expect(document.querySelector('.om-header-update-notice')).toBeNull();

  // Reload in the same tab and in a fresh tab (new sessionStorage): still hidden.
  expect(await mount()).toBeNull();
  sessionStorage.clear();
  expect(await mount()).toBeNull();

  // A newer commit on disk shows the notice again.
  liveHead = '3333333cccc';
  expect((await mount())?.getAttribute('data-phase')).toBe('applied');
});

it('polls while a background source update is applying and transitions to restartRequired', async () => {
  vi.useFakeTimers();
  try {
    let calls = 0;
    const paths: string[] = [];
    vi.mocked(gatewayRequest).mockImplementation(async (path: string) => {
      if (path.startsWith('update/status?automatic=1')) {
        paths.push(path);
        calls += 1;
        if (calls === 1) {
          return {
            status: 'update_available',
            checked: true,
            updateAvailable: true,
            updating: true,
            currentCommit: '1111111aaaa',
            remoteCommit: '4444444dddd',
          };
        }
        return {
          status: 'up_to_date',
          checked: false,
          updateAvailable: false,
          updating: false,
          restartRequired: true,
          runningCommit: '1111111aaaa',
          currentCommit: '4444444dddd',
        };
      }
      return { version: 'test' };
    });

    mountHost(
      <I18nProvider initialLocale="en">
        <SourceUpdateNotice />
      </I18nProvider>,
    );
    await act(async () => { await Promise.resolve(); });
    expect(document.querySelector<HTMLElement>('.om-header-update-notice')?.getAttribute('data-phase')).toBe('applying');

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_100);
    });
    const notice = document.querySelector<HTMLElement>('.om-header-update-notice');
    expect(notice?.getAttribute('data-phase')).toBe('applied');
    expect(notice?.textContent).toContain('Restart to apply');
    expect(calls).toBe(2);
    expect(paths).toEqual(['update/status?automatic=1', 'update/status?automatic=1&poll=1']);

    // Observes a background update scheduled by the initial status check even when updating starts false
    cleanupMounted();
    let observedCalls = 0;
    vi.mocked(gatewayRequest).mockImplementation(async (path: string) => {
      if (path.startsWith('update/status?automatic=1')) {
        observedCalls += 1;
        if (observedCalls === 1) {
          return {
            status: 'update_available',
            checked: true,
            updateAvailable: true,
            currentCommit: '1111111aaaa',
            remoteCommit: '6666666ffff',
          };
        }
        if (observedCalls === 2) {
          return {
            status: 'skipped_ttl',
            checked: false,
            updateAvailable: false,
            pendingApply: true,
            updating: true,
            currentCommit: '1111111aaaa',
            remoteCommit: '6666666ffff',
          };
        }
        return {
          status: 'up_to_date',
          checked: false,
          updateAvailable: false,
          updating: false,
          restartRequired: true,
          runningCommit: '1111111aaaa',
          currentCommit: '6666666ffff',
        };
      }
      return { version: 'test' };
    });
    mountHost(
      <I18nProvider initialLocale="en">
        <SourceUpdateNotice />
      </I18nProvider>,
    );
    await act(async () => { await Promise.resolve(); });
    expect(document.querySelector<HTMLElement>('.om-header-update-notice')?.getAttribute('data-phase')).toBe('idle');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_100);
    });
    expect(document.querySelector<HTMLElement>('.om-header-update-notice')?.getAttribute('data-phase')).toBe('applying');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_100);
    });
    const observedNotice = document.querySelector<HTMLElement>('.om-header-update-notice');
    expect(observedNotice?.getAttribute('data-phase')).toBe('applied');
    expect(observedNotice?.textContent).toContain('Restart to apply');
    expect(observedCalls).toBe(3);

    // Continues polling past 3 minutes (with 10s backoff) and recovers cleanly to idle when 10m budget expires
    cleanupMounted();
    let longCalls = 0;
    vi.mocked(gatewayRequest).mockImplementation(async (path: string) => {
      if (path.startsWith('update/status?automatic=1')) {
        longCalls += 1;
        return {
          status: 'update_available',
          checked: true,
          updateAvailable: true,
          updating: true,
          currentCommit: '1111111aaaa',
          remoteCommit: '5555555eeee',
        };
      }
      return { version: 'test' };
    });
    mountHost(
      <I18nProvider initialLocale="en">
        <SourceUpdateNotice />
      </I18nProvider>,
    );
    await act(async () => { await Promise.resolve(); });
    expect(document.querySelector<HTMLElement>('.om-header-update-notice')?.getAttribute('data-phase')).toBe('applying');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4 * 60_000);
    });
    expect(document.querySelector<HTMLElement>('.om-header-update-notice')?.getAttribute('data-phase')).toBe('applying');
    expect(longCalls).toBeGreaterThan(36);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(7 * 60_000);
    });
    expect(document.querySelector<HTMLElement>('.om-header-update-notice')?.getAttribute('data-phase')).toBe('idle');
  } finally {
    vi.useRealTimers();
  }
});

it.each([
  ['free', 'Free plan', true],
  ['plus', 'Plus plan', true],
  ['max', 'Max plan', false],
  ['go_max', 'Go_max plan', false],
  ['go max', 'Go max plan', false],
  ['go_plus', 'Go_plus plan', true],
])('keeps the header avatar bare on the %s plan and offers an upgrade in the menu only below the top plan outside campaign', async (plan, label, upgrade) => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(BLACK_FRIDAY_ENDS_AT + 60_000);
  try {
    accountMock.account = { state: 'signed-in', plan, user: { name: 'hui' } };
    const openSettings = vi.fn();
    mountHost(<I18nProvider initialLocale="en"><ApplicationAccountMenu settings={null} openSettings={openSettings} /></I18nProvider>);
    await settle();
    expect(document.querySelector('.om-account-trigger')?.textContent).toBe('h');
    await click(document.querySelector('[aria-label="Account menu"]'));
    expect(document.querySelector('[role="menu"]')?.textContent).toContain(label);
    const item = document.querySelector('.om-account-upgrade');
    expect(item !== null).toBe(upgrade);
    if (item) { await click(item); expect(openSettings).toHaveBeenCalledWith('subscription'); }
  } finally {
    vi.useRealTimers();
  }
});

it('renders the Year-End campaign row in the account menu during campaign, upgrades low-quota copy, and suppresses for Ultra', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(BLACK_FRIDAY_STARTS_AT + 60_000);
  try {
    accountMock.account = { state: 'signed-in', plan: 'free', balance: '15.00', quota: { remainingPercent: 75 }, user: { name: 'hui' } };
    mountHost(<I18nProvider initialLocale="en"><ApplicationAccountMenu settings={null} openSettings={() => {}} /></I18nProvider>);
    await settle();
    await click(document.querySelector('[aria-label="Account menu"]'));
    const menu = document.querySelector('[role="menu"]')!;
    const normalRow = menu.querySelector<HTMLAnchorElement>('[data-testid="account-yearend-offer"]');
    expect(normalRow).not.toBeNull();
    expect(normalRow!.textContent).toContain('Year-End · Up to 60% Off');
    expect(normalRow!.getAttribute('data-low-quota')).toBeNull();
    expect(menu.querySelector('.om-account-upgrade')).toBeNull();

    cleanupMounted();
    accountMock.account = { state: 'signed-in', plan: 'plus', balance: '3.00', quota: { remainingPercent: 15 }, user: { name: 'hui' } };
    mountHost(<I18nProvider initialLocale="en"><ApplicationAccountMenu settings={null} openSettings={() => {}} /></I18nProvider>);
    await settle();
    await click(document.querySelector('[aria-label="Account menu"]'));
    const lowMenu = document.querySelector('[role="menu"]')!;
    const lowRow = lowMenu.querySelector<HTMLAnchorElement>('[data-testid="account-yearend-offer"]');
    expect(lowRow).not.toBeNull();
    expect(lowRow!.getAttribute('data-low-quota')).toBe('true');
    expect(lowRow!.textContent).toContain('Quota running low · Up to 60% off');
    expect(lowMenu.querySelector('[data-low="true"]')).not.toBeNull();

    cleanupMounted();
    accountMock.account = { state: 'signed-in', plan: 'ultra', balance: '500.00', quota: { remainingPercent: 100 }, user: { name: 'hui' } };
    mountHost(<I18nProvider initialLocale="en"><ApplicationAccountMenu settings={null} openSettings={() => {}} /></I18nProvider>);
    await settle();
    await click(document.querySelector('[aria-label="Account menu"]'));
    const ultraMenu = document.querySelector('[role="menu"]')!;
    expect(ultraMenu.querySelector('a[href*="pricing"]')).toBeNull();
    expect(ultraMenu.querySelector('.om-account-upgrade')).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

it('arms the checkout return for the Year-End account row in the chrome, with the clicked entry', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(BLACK_FRIDAY_STARTS_AT + 60_000);
  try {
    checkoutMock.mark.mockClear();
    checkoutMock.hook.mockClear();
    accountMock.account = { state: 'signed-in', plan: 'free', balance: '15.00', quota: { remainingPercent: 75 }, user: { name: 'hui' } };
    mountHost(<I18nProvider initialLocale="en"><ApplicationAccountMenu settings={null} openSettings={() => {}} trackingPage="explore" /></I18nProvider>);
    await settle();
    expect(checkoutMock.hook).toHaveBeenLastCalledWith('explore', 'header_pricing', { modality: 'all' }, { enabled: true });
    await click(document.querySelector('[aria-label="Account menu"]'));
    const row = document.querySelector<HTMLAnchorElement>('[data-testid="account-yearend-offer"]')!;
    row.addEventListener('click', event => event.preventDefault());
    // The row swaps in a fresh entry after each click, so read the one the click carried first.
    const entryId = new URL(row.href).searchParams.get('entry_id') ?? new URL(row.href).searchParams.get('od_entry_id');
    await click(row);
    expect(checkoutMock.mark).toHaveBeenCalledTimes(1);
    expect(entryId).toContain(checkoutMock.mark.mock.calls[0]![0]);
  } finally {
    vi.useRealTimers();
  }
});

it('offers no upgrade while billing is unavailable', async () => {
  accountMock.account = { state: 'signed-in', plan: 'free', billingUnavailable: true, user: { name: 'hui' } };
  mountHost(<I18nProvider initialLocale="en"><ApplicationAccountMenu settings={null} openSettings={() => {}} /></I18nProvider>);
  await settle();
  await click(document.querySelector('[aria-label="Account menu"]'));
  expect(document.querySelector('.om-account-upgrade')).toBeNull();
  expect(document.querySelector('[role="menu"] a[href*="pricing"]')).toBeNull();
});

it('displays the signed-in account avatar image inside the header trigger when present', async () => {
  accountMock.account = { state: 'signed-in', plan: 'pro', user: { name: '黄巍', image: 'https://cdn.example.com/login.png' } };
  mountHost(<I18nProvider initialLocale="en"><ApplicationAccountMenu settings={null} openSettings={() => {}} /></I18nProvider>);
  await settle();
  const img = document.querySelector<HTMLImageElement>('.om-account-trigger img');
  expect(img).not.toBeNull();
  expect(img!.getAttribute('src')).toBe('https://cdn.example.com/login.png');
});
