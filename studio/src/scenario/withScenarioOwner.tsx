import { useLayoutEffect, useState, type ComponentType } from 'react';
import { useAccountDeparture } from '../motion/confirmedAccount';
import type { ScenarioWorkspaceProps } from './stepContract';

export function withScenarioOwner(Workspace: ComponentType<ScenarioWorkspaceProps & { canResume: boolean }>) {
  return function ScenarioWorkspace(props: ScenarioWorkspaceProps) {
    const key = useAccountDeparture();
    const { runId, onRoute } = props;
    const [route, setRoute] = useState({ runId, key });
    if (route.runId !== runId) setRoute({ runId, key });

    // Do not mount a new owner's workspace with the previous owner's URL while the router catches up.
    const stale = Boolean(runId && route.runId === runId && route.key !== key);
    useLayoutEffect(() => {
      if (stale) onRoute({ run: null }, true);
    }, [stale, onRoute]);
    if (stale) return null;
    return <Workspace key={key ?? 'guest'} {...props} runId={key === null ? null : runId} canResume={key !== null} />;
  };
}
