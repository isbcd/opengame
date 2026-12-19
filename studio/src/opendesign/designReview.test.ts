// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest';
import type { SuperAgentChat, SuperAgentMessage } from '../../../shared/super-agent';
import { applyDesignReviews, completedDesignReviews } from './designReview';

const batch = vi.fn();
vi.mock('../../../packages/opendesign-studio/src/providers/design-cloud-client', () => ({
  resolveDesignCloudRuntime: async () => ({ workspaceId: 'team', workspaceMemberId: 'member' }),
  createDesignCloudClient: () => ({
    listComments: async () => [
      { commentId: 'a', status: 'open', canManage: true },
      { commentId: 'b', status: 'resolved', canManage: true },
      { commentId: 'c', status: 'open', canManage: false },
      { commentId: 'd', status: 'open', canManage: true },
    ],
    batchUpdateCommentsStatus: batch,
  }),
}));

function snapshot(state: SuperAgentChat['state'], saved: string[] = [], id = 'turn') {
  const user: SuperAgentMessage = {
    id, role: 'user', text: 'Edit', createdAt: 1, savedDesignProjectIds: saved,
    attachments: ['a', 'b', 'c', 'a'].map(commentId => ({
      id: commentId, title: 'Review', kind: 'browser-annotation',
      annotation: { mode: 'design-comment', projectId: 'p', commentId, pageUrl: '/projects/p' },
    })),
  };
  return { state, id: 'chat', messages: [user] };
}

describe('Design review delivery', () => {
  const running = snapshot('running');
  const saved = snapshot('idle', ['p']);
  it.each(['failed', 'cancelled', 'waiting', 'running'] as const)('does not mark %s turns', state => {
    expect(completedDesignReviews(running, snapshot(state, ['p'])).size).toBe(0);
  });
  it('requires a new version of the annotated project from the same user turn', () => {
    for (const next of [snapshot('idle'), snapshot('idle', ['other']), snapshot('idle', ['p'], 'different'),
      { ...saved, id: 'other' }]) {
      expect(completedDesignReviews(running, next).size).toBe(0);
    }
    expect(completedDesignReviews(null, saved).size).toBe(0);
    expect(completedDesignReviews(saved, saved).size).toBe(0);
  });
  it('deduplicates attached comments and respects manual resolution and permissions', async () => {
    const batches = completedDesignReviews(running, saved);
    expect([...batches.get('p')!]).toEqual(['a', 'b', 'c']);
    await applyDesignReviews(batches);
    expect(batch).toHaveBeenCalledExactlyOnceWith('p', { commentIds: ['a'], status: 'pending_review', onlyOpen: true });
  });
});
