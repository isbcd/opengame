import { expect, it, vi } from 'vitest';
import { bundledGames } from '../../motion/game/gameCatalog';
import { bindChatAccount } from '../../motion/chatOwner';
import { setCachedCloudDisklessMode } from '../../utils/cloudRuntime';

export function registerGameSubmissionTests(
  getContainer: () => HTMLElement,
  renderHome: (prompt: string) => { sends: { meta?: Record<string, unknown> }[]; errors: string[] },
  flush: () => Promise<void>,
  pickHomeCard: (title: string) => Promise<unknown>,
  clickSend: () => Promise<void>,
) {
  it.each(['account', 'workspace'])('stops before chat and restores a template when the %s changes during lookup', async change => {
    const template = bundledGames.find(game => game.id === 'apex-drift-3d')!;
    const posts: string[] = [];
    const current = change === 'account'
      ? { user: 'second', workspace: 'shared', label: 'Second' }
      : { user: 'first', workspace: 'other', label: 'First' };
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith('/games/apex-drift-3d/card')) {
        bindChatAccount({ state: 'signed-in', userId: current.user, activeWorkspace: { id: current.workspace } } as Parameters<typeof bindChatAccount>[0]);
        return Response.json(template);
      }
      if (String(input).endsWith('/remix')) {
        const headers = new Headers(init?.headers);
        posts.push(headers.get('x-studio-draft-user-id') + '/' + headers.get('x-studio-draft-workspace-id'));
        if (posts.length === 1) return Response.json({ current, code: change === 'account'
          ? 'DRAFT_OWNER_MISMATCH' : 'DRAFT_WORKSPACE_MISMATCH' }, { status: 409 });
        return Response.json({ game: { ...template, id: 'new-copy', source: 'mine' }, agentInstruction: 'Edit copy' });
      }
      return Response.json({ games: [] });
    });
    setCachedCloudDisklessMode(true);
    try {
      const { sends, errors } = renderHome('Keep my track.');
      await flush();
      await pickHomeCard('Apex Drift 3D game');
      const editor = () => getContainer().querySelector('.om-sa-composer-editor')!.textContent;
      const text = editor();
      await clickSend();
      expect(posts).toEqual(['first/shared']);
      expect(sends).toEqual([]);
      expect(editor()).toBe(text);
      expect(getContainer().querySelector('.om-sa-game-remix-chip')).toBeTruthy();
      expect(errors[0]).toContain(change === 'account' ? 'Second' : 'Refresh');
      if (change === 'account') {
        await clickSend();
        expect(posts).toEqual(['first/shared', 'second/shared']);
        expect(sends).toHaveLength(1);
        expect(sends[0].meta?.submission).toMatchObject({ binding: { owner: { user: 'second' } } });
      }
    } finally { setCachedCloudDisklessMode(null); }
  });
}
