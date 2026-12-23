import { act } from 'react';
import type { Root } from 'react-dom/client';
import { expect, it, onTestFinished, vi } from 'vitest';
import { apiUrl } from '../../../../shared/api-paths';
import { I18nProvider } from '../../i18n/I18n';
import { setPrivateSwrIdentity } from '../../motion/swrCache';
import { bindChatAccount } from '../../motion/chatOwner';
import { communityGames } from '../../motion/game/gameCatalog';
import { setSkinSelection } from '../../motion/game/gameSkins';
import { setCachedCloudDisklessMode, setCloudAuthHint } from '../../utils/cloudRuntime';
import { SuperAgentWorkspace } from '../SuperAgentWorkspace';

export function setupTrialAccount() {
  setCachedCloudDisklessMode(true);
  setCloudAuthHint('authenticated');
  onTestFinished(() => { setCloudAuthHint(null); setCachedCloudDisklessMode(null); });
  const settings = window.happyDOM.settings;
  const loadFrames = settings.enableIframePageLoading;
  settings.enableIframePageLoading = false;
  onTestFinished(() => { settings.enableIframePageLoading = loadFrames; });
}

export function registerRemixConflictTests(getRoot: () => Root) {
  for (const change of ['workspace', 'account']) {
    it.each(['default', 'theme', 'parameter', 'hero', 'reset', 'accepted copy', 'accepted chat', 'failed copy'])('matches the reskin panel and toast after switching ' + change + ' with %s settings', async pick => {
      setupTrialAccount();
      const card = { ...communityGames[0], id: 'trial-' + change + '-' + pick.replace(' ', '-'), title: 'Trial Lantern',
        source: 'template' as const, external: undefined, multiplayer: false, templatePublicationId: '55555555-5555-4555-8555-555555555555',
        remix: { skins: [
          { id: 'classic', name: 'Classic', thumb: 'assets/classic.png' },
          { id: 'sea', name: 'Sea', thumb: 'assets/sea.png' },
        ], params: [{ id: 'time', label: 'Time', min: 10, max: 120, step: 10, default: 40 }] },
      };
      const games = apiUrl('games');
      const path = games + '/' + card.id;
      const fallback = globalThis.fetch;
      const accepted = pick.startsWith('accepted');
      const writes: string[] = [];
      const navigate = vi.fn();
      if (accepted) {
        setPrivateSwrIdentity({ userId: 'first', workspaceId: 'shared' });
        onTestFinished(() => setPrivateSwrIdentity(null));
      }
      const denied = vi.fn(() => Response.json({
        code: change === 'workspace' ? 'DRAFT_WORKSPACE_MISMATCH' : 'DRAFT_OWNER_MISMATCH',
        current: { user: change === 'workspace' ? 'first' : 'second', workspace: 'other', label: 'Second' },
      }, { status: 409 }));
      globalThis.fetch = async (input, init) => {
        const url = String(input);
        if (url === games || url.startsWith(games + '?')) return Response.json({ games: [card], templateSource: 'prism' });
        if (url.startsWith(path + '/card')) return Response.json(card);
        if (url === path + '/remix' || (url === apiUrl('super-agent/chats') && init?.method === 'POST')) {
          const operation = url === path + '/remix' ? 'copy' : 'chat';
          writes.push(operation);
          if (pick === 'failed copy') return Response.json({ error: 'Unavailable' }, { status: 500 });
          if (!accepted) return denied();
          if (pick === 'accepted ' + operation) {
            setPrivateSwrIdentity(change === 'account' ? { userId: 'second', workspaceId: 'shared' } : { userId: 'first', workspaceId: 'other' });
          }
          return Response.json(operation === 'copy'
            ? { game: { ...card, id: 'private-copy', source: 'mine', title: 'Private game' } }
            : { conversation: { id: 'private-chat' } });
        }
        return fallback(input, init);
      };
      await act(async () => getRoot().render(<I18nProvider initialLocale="en"><SuperAgentWorkspace active chatId={null}
        requestedMode="game" requestedGameId={card.id} onChatIdChange={navigate} onOpenDesignProject={vi.fn()} onOpenMotionProject={vi.fn()}
        onOpenAsset={vi.fn()} onOpenBrandKit={vi.fn()} onOpenAgentSettings={vi.fn()} onOpenMcp={vi.fn()} /></I18nProvider>));
      const button = () => document.querySelector<HTMLButtonElement>('[data-testid="remix-make-mine"]');
      await vi.waitFor(() => expect(button()).toBeTruthy());
      await act(async () => setSkinSelection(card.id, {
        skinId: pick === 'theme' ? 'sea' : 'classic',
        params: pick === 'parameter' ? { time: 80 } : pick === 'reset' ? { time: 40 } : {},
        ...(pick === 'hero' ? { hero: 'hero.png' } : {}),
      }));
      bindChatAccount({ state: 'signed-in', userId: 'first', activeWorkspace: { id: 'shared' } } as Parameters<typeof bindChatAccount>[0]);
      await act(async () => button()!.click());
      if (accepted || pick === 'failed copy') {
        expect(writes).toEqual(pick === 'accepted chat' ? ['copy', 'chat'] : ['copy']);
        expect(navigate).not.toHaveBeenCalledWith('private-chat', true);
        expect(document.body.textContent).not.toContain('Private game');
        const panel = document.querySelector('[data-testid="game-remix-panel"]');
        expect(panel).toBeTruthy();
        expect(panel?.querySelector('[role="alert"]')?.textContent).toBe(accepted ? undefined : 'Could not make your copy. Try again.');
        return;
      }
      expect(denied).toHaveBeenCalledTimes(1);
      const message = change === 'account'
        ? 'You are now signed in as Second. Sending again will use this account and charge its credits.'
        : pick === 'default' || pick === 'reset' ? 'Your workspace changed. Refresh the page and send again.'
        : 'Your workspace changed. Refresh the page, then choose your theme and set your parameters again.';
      expect(document.querySelector('[data-testid="game-remix-panel"] [role="alert"]')?.textContent).toBe(message);
      expect(document.querySelector('.hf-toast-row [title]')?.textContent).toBe(message);
    });
  }
}
