import { IconButton } from 'open-design-ui/icon-button';
import { Input as OduiInput } from 'open-design-ui/input';
import { useRef } from 'react';
import { useI18n } from '../../i18n/I18n';
import { RemixIcon } from '../../icons/RemixIcons';
import { cn } from './cn';

export function GallerySearchField({ label, value, onChange, className = '' }: { label: string; value: string; onChange: (value: string) => void; className?: string }) {
  const { t } = useI18n();
  const input = useRef<HTMLInputElement>(null);
  return (
    <OduiInput
      ref={input}
      size="default"
      type="search"
      aria-label={label}
      placeholder={label}
      value={value}
      maxLength={200}
      onValueChange={onChange}
      prefix={<RemixIcon name="search-line" size={16} className="text-text-muted" />}
      suffix={value ? (
        <IconButton
          variant="plain"
          type="button"
          className="om-nav-item om-search-clear"
          aria-label={t('Clear search')}
          title={t('Clear search')}
          onClick={() => { onChange(''); input.current?.focus(); }}
          icon={<RemixIcon name="close-line" size={14} />}
        />
      ) : undefined}
      className={cn('om-search-field gap-2', !value && 'pr-3', className)}
    />
  );
}
