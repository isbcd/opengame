import { hostedPopupApi } from '../utils/hostedPopup';
import { publicUrl } from '../utils/publicBase';

const providerOrigins = {
  google: 'https://accounts.google.com',
  github: 'https://github.com',
  apple: 'https://appleid.apple.com',
};
export type Provider = keyof typeof providerOrigins;
export const socialProviders = Object.keys(providerOrigins) as Provider[];

export function hostedPopupClient(signal: AbortSignal, fetcher: typeof fetch = fetch) {
  async function request(path: 'v1/auth/providers' | 'auth/account/resolve' | 'auth/sign-in/social', body?: object) {
    if (!hostedPopupApi || signal.aborted) throw new Error('Login unavailable');
    const response = await fetcher(`${hostedPopupApi}/api/${path}`, {
      credentials: 'include', cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer',
      signal: AbortSignal.any([signal, AbortSignal.timeout(12_000)]),
      ...(body && { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
    });
    if (!response.ok || signal.aborted) throw new Error('Login unavailable');
    return response.json();
  }
  return {
    providers: () => request('v1/auth/providers'),
    async account(expectedEmail?: string) {
      const { current: account } = await request('auth/account/resolve');
      if (typeof account?.appUserId !== 'string' || !account.appUserId || typeof account.sessionId !== 'string' || !account.sessionId ||
          (expectedEmail !== undefined && (!expectedEmail.trim() || account.email?.trim().toLowerCase() !== expectedEmail.trim().toLowerCase()))) {
        throw new Error('No matching account');
      }
      return { appUserId: account.appUserId as string, sessionId: account.sessionId as string };
    },
    async authorization(provider: Provider, callbackURL: string) {
      const result = await request('auth/sign-in/social', { provider, callbackURL });
      const url = new URL(result.url);
      if (url.origin !== providerOrigins[provider] || url.username || url.password) throw new Error('Invalid provider');
      return url.href;
    },
    async ready(id: string) {
      const response = await fetcher(publicUrl('/auth/session'), {
        headers: { 'x-studio-popup-id': id }, credentials: 'same-origin', cache: 'no-store', redirect: 'error',
        signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
      });
      return response.ok && (await response.json()).popupReady === true;
    },
  };
}
