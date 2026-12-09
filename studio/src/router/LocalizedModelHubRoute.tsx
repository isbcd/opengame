import { useEffect } from 'react';
import { Navigate, useLocation } from 'react-router';
import { localizedModelHubRedirect, localizedModelHubSeoLinks, parseLocalizedModelHubPath } from '../../../shared/localized-model-hub';
import { useI18n } from '../i18n/I18n';

/** Only these landing pages select a language by URL. Other routes keep the existing preference flow. */
export function LocalizedModelHubRoute() {
  const { pathname, search, hash, state } = useLocation();
  const { locale, setLocale } = useI18n();
  const routeLocale = parseLocalizedModelHubPath(pathname)?.locale;
  const redirect = localizedModelHubRedirect(pathname, search, hash, locale);

  useEffect(() => {
    if (routeLocale) setLocale(routeLocale);
  }, [routeLocale, setLocale]);

  useEffect(() => {
    if (!routeLocale) return;
    // Replace server-rendered links on SPA entry and clean them up on exit.
    document.head.querySelectorAll('[data-localized-model-hub]').forEach(link => link.remove());
    const links = localizedModelHubSeoLinks(pathname, window.location.origin).map(({ rel, href, hreflang }) => {
      const link = document.createElement('link');
      link.rel = rel;
      link.href = href;
      if (hreflang) link.hreflang = hreflang;
      link.setAttribute('data-localized-model-hub', '');
      document.head.append(link);
      return link;
    });
    return () => links.forEach(link => link.remove());
  }, [pathname, routeLocale]);

  return redirect ? <Navigate to={redirect} replace state={state} /> : null;
}
