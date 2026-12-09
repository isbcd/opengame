import messages from '../i18n/editor-loading-ui.json';
import type { Locale } from '../i18n/manifest';

const failureMessage = 'Failed to load · Click to reload';

/** The first document's loading shell must remain recoverable even if React never loads. */
export function showStartupFailure(
  shell: HTMLElement | null,
  locale: Locale,
  reload = () => window.location.reload(),
): void {
  // Do not replace a newer React loading boundary or a mounted application.
  if (!shell?.isConnected || shell.parentElement?.id !== 'root') return;
  const retry = document.createElement('a');
  retry.className = 'motion-loading-label';
  retry.href = window.location.href;
  retry.textContent = locale === 'en' ? failureMessage : messages[locale][failureMessage];
  retry.addEventListener('click', event => {
    event.preventDefault();
    reload();
  });
  shell.setAttribute('role', 'alert');
  // Removing the animation mark also releases its WebGL resources via bootLoading's observer.
  shell.replaceChildren(retry);
}
