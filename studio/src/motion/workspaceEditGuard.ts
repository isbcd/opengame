export const WORKSPACE_LOCK = 'om:workspace-session';
let holds = 0;

/** A session cookie is shared with other Studio tabs. Keep it pinned while a
 * project, running conversation, attachment or unsent composer is in use. */
export function pinWorkspace() {
  holds++;
  const controller = new AbortController();
  const { signal } = controller;
  void navigator.locks?.request(WORKSPACE_LOCK, { mode: 'shared', signal }, () => {
    if (!signal.aborted) return new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
  }).catch(() => {});
  return () => {
    holds--;
    controller.abort();
    if (!holds) window.dispatchEvent(new Event('motion:workspace-idle'));
  };
}

export function idleWorkspaceRoute({ pathname, search, hash }: Pick<Location, 'pathname' | 'search' | 'hash'>) {
  const path = pathname.replace(/^\/studio(?=\/|$)/, '') || '/';
  if (hash || !/^\/(?:explore|projects|studios\/game|game|agent|settings(?:\/(?:account|subscription))?)?\/?$/.test(path)) return false;
  const query = new URLSearchParams(search);
  return [...query.keys()].every(key => ['mode', 'tab', 'view', 'lang', 'entry'].includes(key));
}

export function canChangeWorkspace() {
  if (holds || !idleWorkspaceRoute(location)) return false;
  // Private scope invalidation retires stored drafts. Do not initiate it while
  // there is unsent work, including work in a retained, hidden composer.
  if (Array.from(document.querySelectorAll('textarea, [contenteditable="true"]')).some(element =>
    element instanceof HTMLTextAreaElement ? element.value : element.textContent)) return false;
  return !Object.keys(localStorage).some(key =>
    (key === 'motion.home.draft.v1' || key.startsWith('motion.conversation.draft.v1:')) && localStorage.getItem(key));
}
