/**
 * Extensible proactive brief generator ("For you" feed).
 *
 * Ranks actionable Work Agent approvals, publish-ready projects, idle drafts,
 * memory-personalized creative sparks, and scheduled routine discovery cards.
 */
import type {
  ManagedSessionSummary,
  PersonalAgentBriefItem,
  PersonalAgentMemoryItem,
  PersonalAgentScheduledTask,
} from '../../shared/personal-agent.ts';

export type BriefGenerationInput = {
  sessions: readonly ManagedSessionSummary[];
  memories: readonly PersonalAgentMemoryItem[];
  schedules: readonly PersonalAgentScheduledTask[];
  dismissedIds: readonly string[];
  feedbackMap: Record<string, 'up' | 'down'>;
  now?: Date;
};

export function generateProactiveBriefs(input: BriefGenerationInput): PersonalAgentBriefItem[] {
  const dismissed = new Set(input.dismissedIds);
  const items: PersonalAgentBriefItem[] = [];

  const pushIfVisible = (item: Omit<PersonalAgentBriefItem, 'feedback'>) => {
    if (dismissed.has(item.id)) return;
    items.push({
      ...item,
      feedback: input.feedbackMap[item.id] ?? null,
    });
  };

  // 1. Work Agent sessions awaiting approval take highest priority.
  for (const s of input.sessions) {
    if (s.pendingApprovalCount > 0) {
      pushIfVisible({
        id: `brief-approval-${s.chatId}`,
        kind: 'approval',
        title: `Approve next step for ${s.title}`,
        body: s.previewText
          ? `${s.pendingApprovalCount} approval waiting: ${s.previewText}`
          : `This Work Agent session has ${s.pendingApprovalCount} pending approval before it can continue.`,
        badge: 'Needs your approval',
        timestampLabel: 'Now',
        chatId: s.chatId,
        actionLabel: 'Approve',
        actionKind: 'approve',
      });
    }
  }

  // 2. Finished Work Agent projects ready to publish as a live shareable link.
  const publishable = input.sessions.filter(
    (s) => s.state === 'idle' && s.latestProjectKind && s.latestProjectId && s.pendingApprovalCount === 0,
  );
  for (const s of publishable.slice(0, 2)) {
    pushIfVisible({
      id: `brief-publish-${s.chatId}`,
      kind: 'publish_ready',
      title: `Share "${s.title}" live`,
      body: s.previewText
        ? `This ${s.latestProjectKind} project looks ready. ${s.previewText}`
        : `Turn your latest ${s.latestProjectKind} project into a live shareable link in one click.`,
      badge: 'Ready to share',
      timestampLabel: 'Recent',
      chatId: s.chatId,
      actionLabel: 'Publish live',
      actionKind: 'deploy',
    });
  }

  // 3. Idle Work Agent draft follow-up.
  const idleDrafts = input.sessions.filter(
    (s) => s.state === 'idle' && s.pendingApprovalCount === 0 && !publishable.slice(0, 2).some((p) => p.chatId === s.chatId),
  );
  if (idleDrafts[0]) {
    const d = idleDrafts[0];
    pushIfVisible({
      id: `brief-draft-${d.chatId}`,
      kind: 'draft_followup',
      title: `Pick up "${d.title}"`,
      body: d.previewText || 'Jump back into this Work Agent session or ask me to continue it in the background.',
      badge: 'Draft',
      timestampLabel: 'Saved',
      chatId: d.chatId,
      actionLabel: 'Open',
      actionKind: 'open',
    });
  }

  // 4. Memory-personalized creative spark.
  const focusNote = input.memories.find((m) => m.key === 'current_focus' || m.scope === 'working_memory');
  const sparkPrompt = focusNote
    ? `Suggest three polish ideas and a teaser plan for: ${focusNote.content}`
    : 'Create a cozy pixel-art arcade game concept with a matching launch poster';
  pushIfVisible({
    id: focusNote ? `brief-spark-${focusNote.id}` : 'brief-spark-default',
    kind: 'creative_spark',
    title: focusNote ? `Fresh angles for your current focus` : 'Try a fresh creative sprint',
    body: focusNote
      ? `Based on "${focusNote.content}", I can draft quick variations, generate promo visuals, or spin up a fresh Work Agent prototype.`
      : 'Ask me to kick off a game prototype, launch teaser video, or brand poster in the background while we keep chatting.',
    badge: 'Creative spark',
    timestampLabel: 'Picked for you',
    actionLabel: 'Start in Dialog',
    actionKind: 'chat_prompt',
    actionPrompt: sparkPrompt,
  });

  // 5. Invite user to set up their first recurring follow-up routine.
  if (input.schedules.length === 0) {
    pushIfVisible({
      id: 'brief-schedule-intro',
      kind: 'creative_spark',
      title: 'Let me check in on a schedule',
      body: 'Set a daily creative digest or weekly inspiration routine so I proactively summarize your Work Agents and bring fresh ideas.',
      badge: 'Routine',
      timestampLabel: 'Tip',
      actionLabel: 'New follow-up',
      actionKind: 'create_schedule',
    });
  }

  return items;
}
