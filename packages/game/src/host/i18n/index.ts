import { createElement, useLayoutEffect, useSyncExternalStore, type ReactNode } from 'react';
import { createI18n } from '@opendesignai/shell-sdk/react';
import type { Locale } from '../../../../../studio/src/i18n/manifest.ts';
import * as messages from 'virtual:game/messages';
import { catalog } from '../../locales/catalog.ts';

const adapters = createI18n(catalog);
let active: Locale = 'en';
let version = 0;

function ActiveLocale({ children }: { children: ReactNode }) {
  const { locale } = adapters.useI18n();
  useLayoutEffect(() => {
    active = locale;
    messages.setActiveLocale(locale);
    return () => {
      active = 'en';
      messages.setActiveLocale('en');
    };
  }, [locale]);
  return children;
}

export function I18nProvider({ children, initialLocale }: { children: ReactNode; initialLocale?: Locale }) {
  return createElement(adapters.I18nProvider, {
    initialLocale, children: createElement(ActiveLocale, { children }),
  });
}

// A lazy pane can finish warming a namespace without a shell locale change.
function subscribe(notify: () => void) {
  return messages.subscribeLocaleUpdates(() => {
    version++;
    notify();
  });
}

export function useI18n() {
  useSyncExternalStore(subscribe, () => version);
  return adapters.useI18n();
}

export const gameI18n = { ...adapters, I18nProvider, useI18n };
export const readLocale = () => active;
export const { languages, translate, isLocale, sourceMessage, ensureActiveLocaleNamespaces,
  ensureLocaleNamespaces, ensureLocaleLoaded, isLocaleLoaded, isKnownMessage } = messages;
