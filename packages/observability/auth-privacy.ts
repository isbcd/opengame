/** Apply to the outermost sign-in surface, including any separately mounted portals. */
export const authCaptureAttributes = {
  'data-studio-auth-private': '',
  'data-tracert-ignore': '',
  // Tracert also needs a mask when collecting text from an ancestor.
  'data-tracert-mask': '',
  'data-ph-no-capture': '',
  'data-sentry-block': '',
  'data-sentry-mask': '',
  'data-clarity-mask': 'true',
} as const;

export function authSurfaceMounted(): boolean {
  return typeof document !== 'undefined' && Boolean(document.querySelector('[data-studio-auth-private]'));
}

/** A document can open sign-in after a client-side route or account change. */
export function canShowAuthForm(doc: Document): boolean {
  return Boolean(doc.head.querySelector('meta[data-embedded-auth="1"], meta[data-hosted-popup-origin]'));
}

// Match the auth segment across public prefixes, absolute identity URLs and internal routes.
export const AUTH_REQUEST = /\/auth(?=[/?#]|$)/i;

/**
 * SDK fetch observers receive the original arguments and Response before their URL filters run.
 * Route auth directly through the previous layer (including Studio's public base translation).
 * Each synchronous SDK install owns its own layer, in either lazy initialization order.
 */
export function protectAuthFetch(previous: typeof fetch | undefined): () => void {
  if (!previous || window.fetch === previous) return () => {};
  const instrumented = window.fetch;
  const dispatch: typeof fetch = (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const send = AUTH_REQUEST.test(url) ? previous : instrumented;
    return send.call(window, input, init);
  };
  window.fetch = dispatch;
  return () => {
    if (window.fetch === dispatch) window.fetch = instrumented;
  };
}
