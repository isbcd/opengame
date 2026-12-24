import type { AuthStore } from '../../auth/store.ts';
import type { AuthContext } from '../../contracts/auth.ts';
import type { HtmlCloudViewer } from './ports.ts';

export async function resolveHtmlViewer(
  auth: AuthContext,
  store?: Pick<AuthStore, 'findUserById'>,
): Promise<HtmlCloudViewer> {
  const user = await store?.findUserById(auth.userId);
  const userId = auth.appUserId ?? user?.appUserId ?? auth.userId;
  const email = user?.email ?? auth.email ?? null;
  const displayName = user?.displayName ?? auth.displayName ?? email?.split('@')[0] ?? 'Creator';
  const handle = (email ?? displayName).split('@')[0].toLowerCase().replace(/[^a-z0-9._-]/g, '').slice(0, 32);
  return {
    userId, displayName, email, handle: handle || 'creator',
    plan: user?.planTier ?? null, avatarUrl: null, signedIn: Boolean(userId),
  };
}
