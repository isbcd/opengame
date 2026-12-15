/** This test branch is deployed without support for custom runtime settings. */
export function motionLaneEnabled(): boolean {
  return typeof location !== 'undefined' && location.hostname === 'opengame-ogsd.powerformer.net';
}

function mounted(path: string): boolean {
  return path === '/motion' || path.startsWith('/motion/');
}

function entry(url: URL): boolean {
  const page = url.pathname === '/' ? url.searchParams.get('page') : null;
  return mounted(url.pathname) || page === 'motion' ||
    ((/^\/agent\/?$/.test(url.pathname) || page === 'agent') &&
      url.searchParams.get('mode') === 'motion' && !url.searchParams.get('chat')?.trim());
}

function relative(url: URL): string {
  return url.pathname + url.search + url.hash;
}

function safeReturn(value: string | null, origin: string): string | null {
  if (!value || !/^\/(?!\/)/.test(value) || /[\\\u0000-\u001f\u007f]/.test(value)) return null;
  const url = new URL(value, origin);
  if (url.origin !== origin || url.pathname.startsWith('//') || entry(url)) return null;
  return relative(url);
}

/** Old projects, editor hashes and conversations belong to the original database. */
export function motionLaneTarget(target: URL, current: URL): string | null {
  if (!motionLaneEnabled() || target.origin !== current.origin || !entry(target)) return null;
  const url = new URL(target);
  if (!mounted(url.pathname)) {
    url.pathname = '/motion';
    url.searchParams.delete('page');
  }
  // Workspace links retain the old editor selection across pages. It belongs only in returnTo.
  if (url.pathname === '/motion' || url.pathname === '/motion/') {
    url.searchParams.delete('project');
    url.searchParams.delete('session');
    if (url.hash.startsWith('#project/')) url.hash = '';
  }
  const source = safeReturn(relative(current), current.origin);
  const back = safeReturn(url.searchParams.get('returnTo'), current.origin);
  url.searchParams.set('returnTo', source ?? back ?? '/explore');
  return relative(url);
}

export function newMotionTarget(): string | null {
  if (!motionLaneEnabled()) return null;
  return motionLaneTarget(new URL('/motion', location.origin), new URL(location.href));
}

const confirmedLogout = 'motion:confirmed-logout';

/** A retained composer can still have unsent input while Account settings is open. */
export function guardLaneDraft() {
  if (!motionLaneEnabled()) return;
  const warn = (event: BeforeUnloadEvent) => {
    event.preventDefault();
    event.returnValue = true;
  };
  const remove = () => {
    window.removeEventListener('beforeunload', warn);
    window.removeEventListener(confirmedLogout, remove);
  };
  window.addEventListener('beforeunload', warn);
  window.addEventListener(confirmedLogout, remove);
  return remove;
}

export function redirectAfterLogout(): void {
  if (motionLaneEnabled()) window.dispatchEvent(new Event(confirmedLogout));
  window.location.replace('/');
}
