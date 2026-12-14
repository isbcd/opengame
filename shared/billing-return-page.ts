// Only navigation state owned by the Studio router belongs in a billing handoff.
const studioPage = /^\/(?:explore|agent|create|motion|cinema|design|sound|audio|studios|scenarios|game|skills|models|model-hub|assets|brand-kit|settings|mcp-setup|templates|editor|subscription)(?:\/[A-Za-z0-9_-]+)*\/?$/;
const navigationKeys = new Set(['game', 'project', 'task', 'model', 'template', 'view', 'section', 'tab', 'scene', 'skill', 'mode']);

export function billingReturnPage(path: string | undefined): string | undefined {
  if (!path || path.length > 512 || path.includes('#')) return;
  const [pathname, query, extra] = path.split('?');
  if (extra !== undefined || (pathname !== '/' && !studioPage.test(pathname))) return;
  if (query !== undefined && (!query || !query.split('&').every((part) => {
    const match = /^([a-z]+)=([A-Za-z0-9_-]+)$/.exec(part);
    return match && match[0] === part && navigationKeys.has(match[1]);
  }))) return;
  // Accept only a literal same-origin path. Do not normalize unexpected input to another page.
  const parsed = new URL(path, 'https://studio.invalid');
  return parsed.pathname + parsed.search === path ? path : undefined;
}
