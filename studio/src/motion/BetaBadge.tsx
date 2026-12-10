import { brand } from '../../../packages/design-system/index.js';
import { Tooltip } from '../components/ui/Tooltip';
import { useI18n } from '../i18n/I18n';
import { discord } from './CommunityLink';

/** Product-wide beta marker shown beside the logo; opens the community feedback channel. */
export function BetaBadge() {
  const { t } = useI18n();
  const explanation = t('{product} is in beta. Features and results may change. Share feedback on Discord.', { product: brand.editorName });
  return <Tooltip label={explanation} side="bottom" wrap>
    <a className="om-badge om-beta-badge" data-size="xs" href={discord.href}
      target="_blank" rel="noopener noreferrer" aria-label={`Beta. ${explanation}`}>
      Beta
    </a>
  </Tooltip>;
}
