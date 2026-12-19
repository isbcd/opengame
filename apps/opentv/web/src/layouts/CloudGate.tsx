import { useEffect, useState, type ReactNode } from 'react';
import { Button } from 'open-design-ui/button';
import { api, ApiError } from '../api/client';
import { cloudScope, loginPath } from '../api/cloud';
import { isApiMounted } from '../api/transport';
import { tabStorage } from '../store/preferences';
import { useI18n } from '../store/useI18n';

export function CloudGate({ children }: { children: ReactNode }) {
  const scope = cloudScope()!;
  const t = useI18n();
  const [ready, setReady] = useState(false);
  const [error, setError] = useState(!scope.id);
  const [workspace, setWorkspace] = useState(scope.id);
  const [attempt, retry] = useState(0);
  const mounted = isApiMounted();
  useEffect(() => {
    if (!scope.id) return;
    let current = true;
    const key = 'opentv.login.attempt';
    void api.cloudFeatures().then(features => {
      if (!current || scope !== cloudScope()) return;
      if (!features.SingleMainShell) throw new Error('Cloud unavailable');
      scope.features = features;
      if (!mounted) tabStorage().removeItem(key);
      setReady(true);
    }).catch(reason => {
      if (!current || scope !== cloudScope()) return;
      if (!mounted && reason instanceof ApiError && [401, 403].includes(reason.status) &&
          tabStorage().getItem(key) !== scope.id) {
        tabStorage().setItem(key, scope.id);
        window.location.assign(loginPath(new URL(window.location.href), scope.id));
      }
      setError(true);
    });
    return () => { current = false; };
  }, [scope, mounted, attempt]);

  if (ready) return children;
  if (!error) return <div aria-busy="true" />;
  return <div className="otv-app">
    <p role="alert">{scope.id ? t.cloud.unavailable : t.cloud.workspace}</p>
    {mounted ? <Button onClick={() => retry(attempt + 1)}>{t.app.refresh}</Button> :
      <form onSubmit={event => {
        event.preventDefault();
        const url = new URL(window.location.href);
        url.searchParams.set('workspaceId', workspace);
        tabStorage().setItem('opentv.login.attempt', workspace);
        window.location.assign(loginPath(url, workspace));
      }}>
        <input required pattern="[a-zA-Z0-9_-]+" aria-label={t.cloud.workspace}
          value={workspace} onChange={event => setWorkspace(event.target.value)} />
        <Button type="submit">{t.app.signIn}</Button>
      </form>}
  </div>;
}
