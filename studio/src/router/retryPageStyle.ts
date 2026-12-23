// Retry only the stylesheet Vite actually inserted, preserving its CSP nonce,
// CORS attributes and cascade position. A second failure reaches the route boundary.
export function retryPageStyle(url: string) {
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
