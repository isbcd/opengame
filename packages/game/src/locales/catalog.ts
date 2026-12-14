import * as messages from 'virtual:game/messages';
import type { I18nNamespace, Locale } from '../../../../studio/src/i18n/manifest.ts';

const workspace: readonly I18nNamespace[] = ['core', 'game', 'super-agent', 'settings', 'assets'];

function requiredNamespaces() {
  return [...new Set([...workspace, ...messages.getActivatedI18nNamespaces()])];
}

export const catalog = {
  languages: messages.languages,
  translate: messages.translate,
  sourceMessage: messages.sourceMessage,
  isLocaleLoaded: (locale: Locale) => messages.isLocaleLoaded(locale, requiredNamespaces()),
  ensureLocaleLoaded: (locale: Locale) => messages.ensureLocaleNamespaces(locale, requiredNamespaces()),
};
