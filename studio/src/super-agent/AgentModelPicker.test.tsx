// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { AgentModelPicker } from './AgentModelPicker';
import { I18nProvider } from '../i18n/I18n';
import type { LocalAgent } from '../../../shared/local-agents';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
afterEach(() => { act(() => root?.unmount()); document.body.innerHTML = ''; vi.restoreAllMocks(); });

const agent = (id: string, label: string): LocalAgent => ({ id, label, bin: id, icon: id, website: 'https://example.invalid', installed: true, auth: 'signed-in', checkedAt: 'now', models: [] });
const choices = [
  { id: 'pi', label: 'Pi', agent: agent('pi', 'Pi'), ready: true },
  { id: 'gemini', label: 'Gemini CLI', agent: agent('gemini', 'Gemini CLI'), ready: true },
];

async function mount(props: { mediaToolsExpected?: boolean; onChangeSelection?: (next: unknown) => void }) {
  const host = document.createElement('div'); document.body.append(host); root = createRoot(host);
  await act(async () => root.render(
    <I18nProvider initialLocale="en">
      <AgentModelPicker
        open
        onOpenChange={() => {}}
        selection={{ engine: 'pi', model: 'default', reasoning: 'default' } as never}
        activeAgent={choices[0].agent}
        activeRuntime={undefined}
        runtimeOnline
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
