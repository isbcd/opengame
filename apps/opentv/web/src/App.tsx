import { useEffect } from 'react';
import { RouterProvider } from 'react-router';
import { IconTooltips } from './components/common/IconTooltips';
import { createAppRouter } from './router';
import { registerTrackingLoader } from './tracking/tracert';
import { isStudioEmbed } from './utils/studioEmbed';

registerTrackingLoader(() => import('./tracking/tracert-client'));

let appRouter: ReturnType<typeof createAppRouter> | null = null;
const EMBED_BASE = '/opentv-app';

function getAppRouter() {
  if (!appRouter) {
    const basename = typeof window !== 'undefined' && window.location.pathname.startsWith(EMBED_BASE)
      ? EMBED_BASE
      : undefined;
    appRouter = createAppRouter(basename);
  }
  return appRouter;
}

export function App() {
  const router = getAppRouter();

  useEffect(() => {
    if (!isStudioEmbed() || typeof window === 'undefined' || window.self === window.top) return;
    const notify = (pathname: string) => {
      const relative = pathname.startsWith(EMBED_BASE)
        ? pathname.slice(EMBED_BASE.length) || '/'
        : (pathname || '/');
      window.parent.postMessage({ type: 'opentv:route', path: relative }, window.location.origin);
    };
    notify(router.state.location.pathname);
    return router.subscribe((state) => {
      notify(state.location.pathname);
    });
  }, [router]);

  return (
    <>
      <RouterProvider router={router} />
      <IconTooltips />
    </>
  );
}

export default App;
