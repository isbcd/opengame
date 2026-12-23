// Only route-specific business state may cross the host/frame boundary.
export function tvRoute(raw?: string | null, query?: URLSearchParams) {
  const home = { pathname: '/', search: '', path: '/' };
  if (!raw || !raw.startsWith('/') || raw.startsWith('//') || /[\\\u0000-\u001f]/.test(raw)) return home;
  const pathname = raw.split(/[?#]/, 1)[0];
  if (pathname.split('/').some(segment => /^(?:\.|%2e){1,2}$/i.test(segment))) return home;
  const url = new URL(raw, 'https://tv.invalid');
  // Legacy tvPath values can already include a query. Keep that route's parameters together.
  const source = url.search ? url.searchParams : query ?? url.searchParams;
  const route = url.pathname.replace(/\/$/, '');
  let keys: string[] = [];
  if (route === '/remake') keys = ['session', 'adapt', 'run'];
  if (route === '/featured') keys = ['template', 'category'];
  if (/^\/projects\/[^/]+\/interactive(?:\/[^/]+)?$/.test(route)) keys = ['story', 'mode'];
  if (/^\/projects\/[^/]+\/storyboard(?:\/[^/]+)?$/.test(route) && source.get('from') === 'remake') {
    keys = ['from', 'session', 'run'];
  }
  const params = new URLSearchParams();
  for (const key of keys) {
    const value = source.get(key);
    if (value) params.set(key, value);
  }
  const search = params.size ? '?' + params : '';
  return { pathname: url.pathname, search, path: url.pathname + search };
}

export function tvHostPath(raw?: string | null) {
  const { path } = tvRoute(raw);
  return '/studios/tv' + (path === '/' ? '' : path);
}

export function tvPublicHref(href: string, mount: string, host: string) {
  if (href !== mount && !href.startsWith(mount + '/') && !href.startsWith(mount + '?')) return href;
  const { path } = tvRoute(href.slice(mount.length));
  return host + (path === '/' ? '' : path);
}
