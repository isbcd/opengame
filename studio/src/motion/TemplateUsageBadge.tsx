import { useI18n } from '../i18n/I18n';
import { RemixIcon } from '../icons/RemixIcons';
import { formatTemplateUsageCount, useTemplateUsageCount } from './templateUsageCount';
import './monetization/wave2Upsell.css';

export function TemplateUsageBadge({
  templateId,
  heatWeight,
  overlay = false,
  className,
}: {
  templateId: string;
  heatWeight?: number;
  overlay?: boolean;
  className?: string;
}) {
  const { t, locale } = useI18n();
  const count = useTemplateUsageCount(templateId, heatWeight);
  const formatted = formatTemplateUsageCount(count, locale);
  const classes = [
    'om-template-usage-badge',
    overlay ? 'om-template-usage-badge--overlay' : undefined,
    className,
  ].filter(Boolean).join(' ');

  return (
    <span
      className={classes}
      data-testid="template-usage-count"
      data-template-usage-id={templateId}
      data-usage-count={count}
    >
      <RemixIcon name="fire-line" size={11} aria-hidden="true" />
      <span>{t('{count} used', { count: formatted })}</span>
    </span>
  );
}
