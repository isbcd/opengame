/**
 * Server-side relay for the OpenDesign repository star count shown in the studio header.
 *
 * Browsers calling api.github.com anonymously share 60 requests per hour per IP, so visitors behind an office
 * or carrier NAT get 403 and fall back to a stale snapshot. The server reads GitHub at most once per
 * refresh window for every visitor, so the header stays live. GITHUB_TOKEN, when set, raises the server's own limit.
 */
export const OPENDESIGN_STARS_REPOSITORY = 'nexu-io/open-design';
const STARS_API = `https://api.github.com/repos/${OPENDESIGN_STARS_REPOSITORY}`;
const REFRESH_MS = 5 * 60 * 1000;
const FAILURE_RETRY_MS = 60 * 1000;

export type GithubStars = { repository: string; stars: number; fetchedAt: string };

type Fetcher = typeof fetch;

export function createGithubStarsRelay(options: { fetcher?: Fetcher; now?: () => number; token?: string } = {}) {
  const fetcher = options.fetcher ?? fetch;
  const now = options.now ?? Date.now;
  const token = options.token ?? process.env.GITHUB_TOKEN;
  let cached: { stars: number; at: number } | undefined;
  let retryAt = 0;
  let pending: Promise<GithubStars | null> | undefined;

  const snapshot = (): GithubStars | null => cached
    ? { repository: OPENDESIGN_STARS_REPOSITORY, stars: cached.stars, fetchedAt: new Date(cached.at).toISOString() }
    : null;

  /** Latest known count; null only when GitHub has never answered since the server started. */
  return function read(): Promise<GithubStars | null> {
    if (cached && now() - cached.at < REFRESH_MS) return Promise.resolve(snapshot());
    if (now() < retryAt) return Promise.resolve(snapshot());
    if (pending) return pending;
    pending = (async () => {
      try {
        const headers: Record<string, string> = { Accept: 'application/vnd.github+json', 'User-Agent': 'opendesign-studio' };
        if (token) headers.Authorization = `Bearer ${token}`;
        const response = await fetcher(STARS_API, { headers, signal: AbortSignal.timeout(5000) });
        if (!response.ok) throw new Error(`GitHub ${response.status}`);
        const { stargazers_count: stars } = await response.json() as { stargazers_count?: unknown };
        if (typeof stars !== 'number' || !Number.isSafeInteger(stars) || stars < 0) throw new Error('Invalid star count');
        cached = { stars, at: now() };
      } catch {
        retryAt = now() + FAILURE_RETRY_MS;
      } finally {
        pending = undefined;
      }
      return snapshot();
    })();
    return pending;
  };
}

export const readGithubStars = createGithubStarsRelay();
