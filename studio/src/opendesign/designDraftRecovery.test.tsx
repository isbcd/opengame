// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { DraftRecoveryContext } from '../../../packages/opendesign-studio/src/components/cloud/draftRecovery';
import { useRevokedDraft } from '../../../packages/opendesign-studio/src/components/cloud/useCloudWorkspaceSession';
import { useDesignDraftRecovery } from './useDesignDraftRecovery';

const auth = vi.hoisted(() => ({ owner: '' }));
vi.mock('../super-agent/superAgentClient', () => ({ superAgentCacheOwner: () => auth.owner }));
afterEach(() => vi.unstubAllGlobals());

function Editor({ dirty }: { dirty: boolean }) {
  useRevokedDraft(dirty ? 'local changes' : undefined, 'author', 'team');
  return null;
}

it.each(['revoked', 'account changed', 'still a member', 'same owner', 'clean', 'logged out', 'late response', 'offline'])(
  'rechecks a draft after the chat viewer unmounts (%s)', async mode => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    auth.owner = 'cloud:author:team|1';
    const fetchSession = vi.fn(async () => {
      if (mode === 'offline') throw new Error('Offline');
      if (mode === 'late response') auth.owner = 'cloud:other:personal|3';
      return Response.json({
        authenticated: true, user: { appUserId: mode === 'account changed' ? 'other' : 'author' },
        activeWorkspaceId: 'home',
        workspaces: [
          { workspaceId: 'home', workspaceType: 'personal' },
          ...(mode === 'still a member' ? [{ workspaceId: 'team', workspaceType: 'team' }] : []),
        ],
      });
    });
    vi.stubGlobal('fetch', fetchSession);
    const host = document.createElement('div');
    const root = createRoot(host);
    function Shell({ open }: { open: boolean }) {
      const recovery = useDesignDraftRecovery(auth.owner);
      return <DraftRecoveryContext.Provider value={recovery.register}>
        {open && <Editor dirty={mode !== 'clean'} />}
        {recovery.text && <textarea readOnly value={recovery.text} />}
      </DraftRecoveryContext.Provider>;
    }
    try {
      await act(async () => root.render(<Shell open />));
      if (mode !== 'same owner') auth.owner = mode === 'logged out' ? 'cloud:|2' : 'cloud:author:home|2';
      await act(async () => root.render(<Shell open={false} />));
      const recovered = host.querySelector('textarea');
      if (mode === 'revoked') {
        expect(recovered?.value).toBe('local changes');
        expect(recovered?.readOnly).toBe(true);
        auth.owner = 'cloud:|3';
        await act(async () => root.render(<Shell open={false} />));
        expect(host.querySelector('textarea')).toBeNull();
      } else {
        expect(recovered).toBeNull();
      }
      if (['same owner', 'clean', 'logged out'].includes(mode)) expect(fetchSession).not.toHaveBeenCalled();
    } finally {
      await act(async () => root.unmount());
    }
  },
);
