import { resolvePublishMarket } from '../super-agent/gamePublish/publishAudience';

export const embeddedEditors = true;
export function usePublishMarket(locale: string, explicit?: boolean) {
  return resolvePublishMarket(locale, { localeExplicit: explicit });
}

// Standalone builds already include the community prompts.
export const prepareCommunityRemix: (() => Promise<void>) | undefined = undefined;
