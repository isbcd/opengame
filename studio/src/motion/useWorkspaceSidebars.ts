import { useCallback, useEffect, useState } from 'react';
import isMobile from 'ismobilejs';
import type { MotionWorkspaceTarget } from './WorkspaceChromeContext';

export function useWorkspaceSidebars(locationKey: string, editorRoute: boolean) {
  const [narrow, setNarrow] = useState(() => window.innerWidth < 768);
  const [mobileViewport, setMobileViewport] = useState(() => window.innerWidth < 640);
  const [phone] = useState(() => isMobile(window.navigator).phone);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [motionDrawer, setMotionDrawer] = useState<MotionWorkspaceTarget | null>(null);
  const closeMotionDrawer = useCallback(() => setMotionDrawer(null), []);
  useEffect(closeMotionDrawer, [locationKey, closeMotionDrawer]);
  const [appSidebarOpen, setAppSidebarOpen] = useState(() => {
    try {
      const saved = localStorage.getItem('openmotion.app-sidebar.open');
      if (saved === '0' || saved === 'false') return false;
      if (saved === '1' || saved === 'true') return true;
    } catch { /* Ignore unavailable storage. */ }
    return true;
  });
  const [appSidebarDrawerOpen, setAppSidebarDrawerOpen] = useState(false);
  useEffect(() => setAppSidebarDrawerOpen(false), [locationKey]);
  const updateAppSidebarOpen = useCallback((next: boolean) => {
    setAppSidebarOpen(next);
    if (!narrow) {
      try { localStorage.setItem('openmotion.app-sidebar.open', next ? '1' : '0'); } catch { /* Ignore unavailable storage. */ }
    }
  }, [narrow]);
  useEffect(() => setSidebarOpen(false), [editorRoute]);
  const toggleSidebar = useCallback(() => setSidebarOpen(open => !open), []);

  useEffect(() => {
    const query = window.matchMedia('(max-width: 767px)');
    const mobileQuery = window.matchMedia('(max-width: 639px)');
    const update = () => {
      // Close the desktop list in the same render that enables the modal drawer.
      if (query.matches) {
        setSidebarOpen(false);
      }
      setAppSidebarDrawerOpen(false);
      setNarrow(query.matches);
      setMobileViewport(mobileQuery.matches);
    };
    query.addEventListener('change', update);
    mobileQuery.addEventListener('change', update);
    return () => {
      query.removeEventListener('change', update);
      mobileQuery.removeEventListener('change', update);
    };
  }, []);

  return {
    narrow, mobileViewport, phone, sidebarOpen, setSidebarOpen, toggleSidebar,
    motionDrawer, setMotionDrawer, closeMotionDrawer, appSidebarOpen, updateAppSidebarOpen,
    appSidebarDrawerOpen, setAppSidebarDrawerOpen,
  };
}
