declare module 'virtual:game-locale/catalog' {
  type Manifest = typeof import('../../../../studio/src/i18n/manifest.ts');
  type Language = import('../../../../studio/src/i18n/manifest.ts').NonEnglishLocale;
  type Message = import('../../../../studio/src/i18n/manifest.ts').Message;
  export const metadata: Pick<Manifest, 'languages' | 'I18N_NAMESPACES' | 'NON_ENGLISH_LOCALES'> & {
    base: string;
    versions: Record<Language, string>;
    boot: Record<Language, Record<string, Message>>;
    reverse: Record<string, string>;
    singular: Record<string, string>;
  };
}

declare module 'virtual:game-locale/offline-feed' {
  const items: import('../../../../shared/game-community-feed.ts').CommunityFeedItem[];
  export default items;
}
