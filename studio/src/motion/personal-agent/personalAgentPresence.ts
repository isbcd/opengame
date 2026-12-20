import { useSyncExternalStore } from 'react';
import type { ChannelSummary } from '../../../../shared/channels';
import {
  DEFAULT_PERSONAL_AGENT_NAME,
  type PersonalAgentStateSnapshot,
} from '../../../../shared/personal-agent';

export interface PersonalAgentPresenceSnapshot {
  name: string;
  paused: boolean;
  runningCount: number;
  waitingCount: number;
  unreadBriefCount: number;
  connectedChannelCount: number;
  loaded: boolean;
}

const DEFAULT_SNAPSHOT: PersonalAgentPresenceSnapshot = {
  name: DEFAULT_PERSONAL_AGENT_NAME,
  paused: false,
  runningCount: 0,
  waitingCount: 0,
  unreadBriefCount: 0,
  connectedChannelCount: 0,
  loaded: false,
};

let currentSnapshot: PersonalAgentPresenceSnapshot = DEFAULT_SNAPSHOT;
const listeners = new Set<() => void>();

function snapshotsEqual(
  a: PersonalAgentPresenceSnapshot,
  b: PersonalAgentPresenceSnapshot,
): boolean {
  return (
    a.name === b.name
    && a.paused === b.paused
    && a.runningCount === b.runningCount
    && a.waitingCount === b.waitingCount
    && a.unreadBriefCount === b.unreadBriefCount
    && a.connectedChannelCount === b.connectedChannelCount
    && a.loaded === b.loaded
  );
}

function emit(): void {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getSnapshot(): PersonalAgentPresenceSnapshot {
  return currentSnapshot;
}

/**
 * Publishes lightweight Personal Agent status from the active Iris panel so
 * the docked sidebar entry reflects live name, pause state, task counts, and
 * connected channels without introducing extra background polling.
 */
export function publishPersonalAgentPresence(
  snapshot: PersonalAgentStateSnapshot,
  channels?: readonly ChannelSummary[],
): void {
  const runningCount = snapshot.sessions.filter((session) => session.state === 'running').length;
  const waitingCount = snapshot.sessions.filter(
    (session) => session.state === 'waiting' || session.pendingApprovalCount > 0,
  ).length;
  const unreadBriefCount = snapshot.workspaceSummary?.unreadProactiveCount ?? 0;
  const connectedChannelCount = channels
    ? channels.filter((channel) => channel.enabled).length
    : currentSnapshot.connectedChannelCount;

  const next: PersonalAgentPresenceSnapshot = {
    name: snapshot.profile.name?.trim() || DEFAULT_PERSONAL_AGENT_NAME,
    paused: Boolean(snapshot.profile.paused),
    runningCount,
    waitingCount,
    unreadBriefCount,
    connectedChannelCount,
    loaded: true,
  };

  if (snapshotsEqual(currentSnapshot, next)) return;
  currentSnapshot = next;
  emit();
}

export function usePersonalAgentPresence(): PersonalAgentPresenceSnapshot {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function resetPersonalAgentPresenceForTest(): void {
  currentSnapshot = DEFAULT_SNAPSHOT;
  emit();
}
