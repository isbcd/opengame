// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { AgentModelPicker } from './AgentModelPicker';
import { I18nProvider } from '../i18n/I18n';
import type { LocalAgent } from '../../../shared/local-agents';
import { reportYearEndView } from '../motion/yearEndTracking';

vi.mock('../motion/yearEndTracking', async importOriginal => {
  const actual = await importOriginal<typeof import('../motion/yearEndTracking')>();
  return { ...actual, reportYearEndView: vi.fn() };
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
afterEach(() => { act(() => root?.unmount()); document.body.innerHTML = ''; vi.restoreAllMocks(); });

const agent = (id: string, label: string): LocalAgent => ({ id, label, bin: id, icon: id, website: 'https://example.invalid', installed: true, auth: 'signed-in', checkedAt: 'now', models: [] });
const choices = [
  { id: 'pi', label: 'Pi', agent: agent('pi', 'Pi'), ready: true },
  { id: 'gemini', label: 'Gemini CLI', agent: agent('gemini', 'Gemini CLI'), ready: true },
];

async function mount(props: {
  compact?: boolean;
  offline?: boolean;
  noRunnableAgent?: boolean;
  mediaToolsExpected?: boolean;
  onChangeSelection?: (next: unknown) => void;
  open?: boolean;
}, reuse = false) {
  if (!reuse) { const host = document.createElement('div'); document.body.append(host); root = createRoot(host); }
  await act(async () => root.render(
    <I18nProvider initialLocale="en">
      <AgentModelPicker
        open={props.open ?? true}
        onOpenChange={() => {}}
        selection={{ engine: 'pi', model: 'default', reasoning: 'default' } as never}
        activeAgent={choices[0].agent}
        activeRuntime={undefined}
        compact={props.compact}
        noRunnableAgent={props.noRunnableAgent}
        runtimeOnline={!props.offline}
        engineChoices={choices}
        browsingEngine="pi"
        inspectingEngine={null}
        onBrowseEngine={() => {}}
        onChangeSelection={props.onChangeSelection ?? (() => {})}
        onOpenAgentSettings={() => {}}
        mediaToolsExpected={props.mediaToolsExpected}
      />
    </I18nProvider>,
  ));
}

it('reflects Agent availability in the compact trigger and keeps the connection action visible', async () => {
  await mount({ compact: true, open: false });
  const trigger = document.querySelector<HTMLButtonElement>('.om-sa-model-trigger')!;
  expect(trigger.querySelector('.om-sa-status-dot[data-ready]')).toBeTruthy();
  expect(trigger.getAttribute('aria-label')).toContain('Pi');
  await mount({ compact: true, open: false, offline: true }, true);
  expect(trigger.querySelector('.om-sa-status-dot[data-ready]')).toBeNull();
  expect(trigger.getAttribute('aria-label')).toContain('Unavailable');
  await mount({ compact: true, open: false, noRunnableAgent: true }, true);
  expect(trigger.hasAttribute('data-compact')).toBe(false);
  expect(trigger.textContent).toBe('Connect Agent');
});

it('names the engine the switch button actually offers for Agents without media tools', async () => {
  const onChangeSelection = vi.fn();
  await mount({ onChangeSelection });
  const note = document.querySelector('[data-agent-capability="no-media-tools"]');
  expect(note?.textContent).toContain('Switch to Gemini CLI to create media.');
  expect(note?.textContent).not.toContain('Codex');
  await act(async () => (document.querySelector('[data-agent-capability-action="switch"]') as HTMLButtonElement).click());
  expect(onChangeSelection).toHaveBeenCalledWith(expect.objectContaining({ engine: 'gemini', model: 'default' }));
});

it('hides the media hint when the conversation runs without media tools', async () => {
  await mount({ mediaToolsExpected: false });
  expect(document.querySelector('[data-agent-capability="no-media-tools"]')).toBeNull();
});

it('shows the Year-End upgrade bar during the campaign and hides it for Ultra subscribers', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(Date.parse('2026-12-15T12:00:00+08:00'));
  try {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ state: 'signed-in', plan: 'free' })));
    await mount({});
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
    expect(document.querySelector('.om-sa-model-yearend-bar')).not.toBeNull();

    act(() => root.unmount());
    document.body.innerHTML = '';
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ state: 'signed-in', plan: 'ultra' })));
    await mount({});
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
    expect(document.querySelector('.om-sa-model-yearend-bar')).toBeNull();
  } finally {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});

it('gives each opening of the Agent picker its own Year-End entry, shared by its exposure and its link', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(Date.parse('2026-12-15T12:00:00+08:00'));
  vi.mocked(reportYearEndView).mockClear();
  const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
  const shownEntry = () => new URL(document.querySelector<HTMLAnchorElement>('.om-sa-model-yearend-bar a, a.om-sa-model-yearend-bar')!.href).searchParams.get('od_entry_id')!.replace(/^[a-z]+-/, '');
  try {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ state: 'signed-in', plan: 'free' })));
    await mount({ open: true });
    await settle();
    const first = shownEntry();
    await mount({ open: false }, true);
    await settle();
    await mount({ open: true }, true);
    await settle();
    const second = shownEntry();
    const views = vi.mocked(reportYearEndView).mock.calls.map(([, area, , fields]) => ({ area, entry: fields.entry_id }));
    expect(views).toEqual([{ area: 'model_picker', entry: first }, { area: 'model_picker', entry: second }]);
    expect(second).not.toBe(first);
  } finally {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});
