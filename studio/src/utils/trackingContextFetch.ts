import { apiRelativePath } from '../../../shared/api-paths';
import { currentTrackingContext } from '../../../tracking/browser-attribution';

/** Only Studio's two same-origin API prefixes receive the landing context. */
export function trackingContextRequestInit(input: RequestInfo | URL, init?: RequestInit): RequestInit | undefined {
  if (typeof window === 'undefined') return init;
  let url: URL;
  try {
    url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url, window.location.href);
  } catch {
    return init;
  }
  if (url.origin !== window.location.origin || !apiRelativePath(url.pathname)) return init;
  const context = currentTrackingContext();
  if (!context) return init;
  // RequestInit.headers replaces Request.headers when supplied, just as native fetch does.
  const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
  headers.set('X-Tracking-Context', context);
  return { ...init, headers };
}

/**
 * Cover every application API fetch, including callers following server-returned
 * URLs rather than going through gatewayRequest/motionApi. Install before the
 * shell or lazy routes can start fetching. Other origins and paths are untouched.
 */
export function installTrackingContextFetch(host: Window = window): () => void {
  if (typeof host.fetch !== 'function') return () => {};
  const original = host.fetch;
  const wrapped: typeof fetch = (input, init) => original.call(host, input, trackingContextRequestInit(input, init));
  host.fetch = wrapped;
  return () => { if (host.fetch === wrapped) host.fetch = original; };
}
