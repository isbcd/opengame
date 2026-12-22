import type { WorkspaceCollabContext } from '../../shims/contracts';
import { useEffect, useRef, useState } from 'react';
import { canOpenBrowserConsole, openBrowserMembersConsole } from '../../collab/browser-workspace';

export function useCloudMemberConsole(context: WorkspaceCollabContext) {
  const active = useRef<AbortController | null>(null);
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const members = canOpenBrowserConsole(context, 'members');
  const invite = canOpenBrowserConsole(context, 'invite');
  // Focus refreshes the same membership with a new object while the handoff can be in flight.
  useEffect(() => {
    setPending(false);
    setFailed(false);
    return () => { active.current?.abort(); active.current = null; };
  }, [context.workspaceId, context.workspaceMemberId, context.workspaceSettingsUrl,
    context.workspaceType, context.lifecycleState, context.role, members, invite]);

  async function open(intent: 'members' | 'invite') {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setPending(true);
    setFailed(false);
    const opened = await openBrowserMembersConsole(context, intent, controller.signal);
    if (controller.signal.aborted) return;
    active.current = null;
    setPending(false);
    setFailed(!opened);
  }

  return { members, invite, pending, failed, open };
}
