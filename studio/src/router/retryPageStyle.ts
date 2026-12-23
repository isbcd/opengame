// The Vite helper shares the original rejection across all dependent routes.
// Key by that failure so concurrent opens and stale batches join one retry.
const retries = new WeakMap<Error, Promise<void>>();
type StyleBatch = [PromiseSettledResult<unknown>[], Record<string, unknown>];

export async function retryPageStyle([results, seen]: StyleBatch) {
  await Promise.all(results.map(result => {
    if (result.status !== 'rejected') return;
    const error = result.reason;
    if (!(error instanceof Error)) throw error;
    let retry = retries.get(error);
    if (!retry) {
      const url = /^Unable to preload CSS for (.+)$/.exec(error.message)?.[1];
      if (!url) throw error;
      retry = replaceStyle(url).then(() => { seen[url] = true; });
      retries.set(error, retry);
    }
    return retry;
  }));
}

// Preserve CSP nonce, CORS attributes and cascade position.
async function replaceStyle(url: string) {
  const link = Array.from(document.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]'))
    .find(item => item.href === url);
  if (!link) throw new Error('Missing route stylesheet');
  return new Promise<void>((resolve, reject) => {
    const retry = link.cloneNode() as HTMLLinkElement;
    retry.onload = () => resolve();
    retry.onerror = () => reject(new Error('Unable to restore route stylesheet'));
    link.replaceWith(retry);
  });
}
