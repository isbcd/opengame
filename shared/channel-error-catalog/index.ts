/**
 * Unified entry point for the Prism-ready multi-platform, multi-locale
 * channel error catalog.
 */

export {
  CHANNEL_ERROR_CODES,
  isChannelErrorCode,
  type ChannelErrorCode,
  type ChannelErrorSeverity,
} from './codes.ts';

export {
  classifyChannelError,
  type ClassifiedChannelError,
  type ClassifyChannelErrorInput,
} from './classifier.ts';

export {
  SUPPORTED_ERROR_LOCALES,
  interpolateTemplate,
  listMissingCatalogCodes,
  normalizeErrorLocale,
  resolveChannelErrorEntry,
  resolveLocaleChain,
  sanitizeActionUrl,
  sanitizeCatalogDocument,
  type ChannelErrorAction,
  type ChannelErrorActionKind,
  type ChannelErrorCatalogDocument,
  type ChannelErrorContent,
  type ChannelErrorEntry,
  type ChannelErrorPlatformOverride,
  type ChannelErrorTemplateVars,
  type ResolvedChannelError,
  type SupportedErrorLocale,
} from './schema.ts';

export {
  CHANNEL_ERROR_CATALOG_RESOURCE_ID,
  getSeedChannelErrorCatalog,
  loadChannelErrorCatalog,
  resetChannelErrorCatalogCacheForTests,
  type LoadedChannelErrorCatalog,
} from './prism-loader.ts';

export {
  renderFeishuErrorCard,
  type FeishuCardButtonElement,
  type FeishuCardElement,
  type FeishuCardHeaderTemplate,
  type FeishuErrorCard,
} from './renderers/feishu.ts';

export {
  renderDiscordErrorEmbed,
  type DiscordEmbedField,
  type DiscordErrorEmbed,
} from './renderers/discord.ts';

export {
  renderSlackErrorBlocks,
  type SlackActionButton,
  type SlackActionsBlock,
  type SlackBlock,
  type SlackContextBlock,
  type SlackErrorPayload,
  type SlackHeaderBlock,
  type SlackSectionBlock,
} from './renderers/slack.ts';

export {
  renderWebError,
  renderWebErrorFromResolved,
  type WebChannelErrorAlert,
  type WebErrorTone,
} from './renderers/web.ts';
