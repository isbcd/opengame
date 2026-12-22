import { act } from 'react';
import type { Root } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { SUPER_AGENT_API } from '../../../../shared/super-agent';
import { I18nProvider } from '../../i18n/I18n';
import * as trackingV2 from '../../motion/trackingV2';
import { SuperAgentWorkspace } from '../SuperAgentWorkspace';
import { clearSuperAgentCache } from '../superAgentClient';
import { CHAT_ID, sampleChat } from './workspaceSamples';

export function registerFirstSendTests(
  current: () => { root: Root; container: HTMLDivElement },
  flush: () => Promise<void>,
  mockMotionTemplateCatalog: () => void,
  getComposerEditor: () => HTMLElement,
  typeInComposer: (editor: HTMLElement, text: string, options?: { clear?: boolean }) => Promise<void>,
) {
  const chatUrl = `${SUPER_AGENT_API}/chats/${CHAT_ID}`;
  const success = () => Response.json({
    conversation: { ...sampleChat, artifacts: [], activeArtifactId: undefined, approvals: [] },
    turnStarted: true,
  });
  const failure = () => Response.json({ error: 'Unavailable' }, { status: 503 });

  function setup(mode: 'design' | 'motion', send: () => Promise<Response> | Response) {
    const { root, container } = current();
    clearSuperAgentCache();
    vi.spyOn(trackingV2, 'isTrackingV2Active').mockReturnValue(true);
    const clicks = vi.spyOn(trackingV2, 'trackV2ElementClicked').mockReturnValue('queued');
    const views = vi.spyOn(trackingV2, 'trackV2ElementViewed').mockReturnValue('queued');
    mockMotionTemplateCatalog();
    const fallback = globalThis.fetch;
    const post = vi.fn(send);
    globalThis.fetch = async (input, init) => {
      const url = String(input);
      if (url === chatUrl && (!init?.method || init.method === 'GET')) {
        return Response.json({ conversation: { ...sampleChat, state: 'idle', approvals: [], messages: [], artifacts: [], activeArtifactId: undefined } });
      }
      if (init?.method === 'POST' && (url === `${chatUrl}/turn` || url === `${SUPER_AGENT_API}/chats`)) return post();
      return fallback(input, init);
    };
    const render = async (chatId: string | null) => {
      await act(async () => root.render(
        <I18nProvider initialLocale="en">
          <SuperAgentWorkspace active chatId={chatId} requestedMode={mode} onChatIdChange={vi.fn()}
            onOpenDesignProject={vi.fn()} onOpenMotionProject={vi.fn()} onOpenAsset={vi.fn()}
            onOpenBrandKit={vi.fn()} onOpenAgentSettings={vi.fn()} onOpenMcp={vi.fn()} />
        </I18nProvider>,
      ));
      await flush();
    };
    const click = async (selector: string) => {
      await act(async () => container.querySelector<HTMLButtonElement>(selector)!.click());
      await flush();
    };
    const events = () => clicks.mock.calls.map(([p]) => p).filter(p =>
      p.area === (mode === 'motion' ? 'motion_composer' : 'design_module_deck'));
    return { render, click, post, events, views };
  }

  it.each(['scene', 'inspiration', 'template', 'manual', 'rewrite', 'edited', 'failed'])(
    'attributes Motion first sends to the active draft source (%s)', async kind => {
      const { render, click, post, events, views } = setup('motion', kind === 'failed' ? failure : success);
      await render(null);
      expect(events()).toEqual([]);
      if (kind !== 'manual') await click('.om-sa-design-deck-card');
      if (kind === 'inspiration') await click('.om-sa-prompt-starter-card');
      if (kind === 'template') await click('.om-sa-showcase-card');
      if (kind === 'manual' || kind === 'rewrite' || kind === 'edited') {
        await typeInComposer(getComposerEditor(), 'private creative direction', { clear: kind === 'rewrite' });
      }
      if (kind === 'manual') {
        await act(async () => {
          getComposerEditor().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
        });
        await flush();
      } else await click('.om-sa-send-btn');
      expect(post).toHaveBeenCalledTimes(1);
      const source = kind === 'rewrite' ? 'manual' : kind === 'edited' || kind === 'failed' ? 'scene' : kind;
      const pick = events().find(p => p.element === source);
      expect(pick).toBeDefined();
      if (kind === 'template') {
        expect(pick).toMatchObject({ template_id: 'product', position: 1 });
        expect(views).toHaveBeenCalledWith(expect.objectContaining({
          area: 'motion_composer', element: 'template', template_id: 'product',
        }), expect.anything());
      }
      if (kind === 'edited') expect(events().some(p => p.element === 'edit_prompt')).toBe(true);
      expect(events()).toContainEqual(expect.objectContaining({
        element: kind === 'manual' ? 'send_enter' : 'send_button', option_value: source, entry_id: pick!.entry_id,
      }));
      const accepted = events().filter(p => p.element === 'send_accepted');
      expect(accepted).toHaveLength(kind === 'failed' ? 0 : 1);
      if (kind !== 'failed') expect(accepted[0]).toMatchObject({
        chat_id: sampleChat.id, option_value: source, entry_id: pick!.entry_id,
      });
      expect(JSON.stringify(events())).not.toContain('private creative direction');
    },
  );

  it.each([
    ['motion', 'retry'], ['design', 'retry'],
    ['motion', 'switch'], ['design', 'switch'],
    ['motion', 'accept'], ['design', 'accept'],
  ] as const)('tracks %s first sends across a pending request (%s)', async (mode, action) => {
    const existing = action !== 'retry';
    let finish!: (response: Response) => void;
    const pending = new Promise<Response>(resolve => { finish = resolve; });
    const { render, click, post, events } = setup(mode, success);
    post.mockImplementationOnce(() => pending);
    await render(existing ? CHAT_ID : null);
    await click('.om-sa-design-deck-card');
    if (mode === 'design') await typeInComposer(getComposerEditor(), 'Make a sample page');
    const source = mode === 'motion' ? 'scene' : 'prototype';
    const entry = events().find(p => p.element === source);
    expect(entry?.entry_id).toEqual(expect.any(String));
    const accepted = () => events().filter(p => p.element === (mode === 'motion' ? 'send_accepted' : 'generate'));
    await click('.om-sa-send-btn');
    expect(post).toHaveBeenCalledTimes(1);
    expect(accepted()).toHaveLength(0);
    if (existing) await render(null);
    await act(async () => finish(action === 'accept' ? success() : failure()));
    await flush();
    if (action !== 'accept') expect(accepted()).toHaveLength(0);
    if (action === 'switch') return;
    if (action === 'retry') {
      await click('.om-sa-send-btn');
      expect(post).toHaveBeenCalledTimes(2);
    }
    expect(accepted()).toMatchObject([{ entry_id: entry!.entry_id, option_value: source, chat_id: CHAT_ID }]);
  });
}
