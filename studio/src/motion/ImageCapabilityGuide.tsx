import { Button } from 'open-design-ui/button';
import { useState, type ReactElement } from 'react';
import { useI18n } from '../i18n/I18n';
import { RemixIcon } from '../icons/RemixIcons';
import { Popover } from '../components/ui/Popover';
import { imageCapabilityGuide } from './imageGuides';

/**
 * Wraps an image capability tab with its hover guide: a preview, what the capability does, what it needs, and an action
 * that fills an example prompt. Hover or keyboard focus opens it; pressing the tab still switches capability.
 */
export function ImageCapabilityGuide({ sceneId, trigger, onView, onFillExample }: {
  sceneId: string;
  trigger: ReactElement;
  /** Called each time the guide opens. */
  onView: () => void;
  onFillExample: (prompt: string) => void;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const guide = imageCapabilityGuide(sceneId);
  if (!guide) return trigger;
  return <Popover
    trigger={trigger}
    openOnHover
    side="top"
    align="center"
    open={open}
    initialFocus={false}
    finalFocus={false}
    aria-label={t(guide.title)}
    className="om-capability-guide"
    onOpenChange={(next, details) => {
      // A press on the tab switches capability; it never pins the guide open.
      if (next && details.reason === 'trigger-press') return;
      setOpen(next);
      if (next) onView();
    }}
  >
    <div className="om-capability-guide-media">
      <img src={guide.poster} alt="" style={{ objectPosition: guide.posterPosition }} />
    </div>
    <div className="om-capability-guide-copy">
      <div className="om-capability-guide-title-row">
        <strong>{t(guide.title)}</strong>
        <span className="om-capability-guide-tag">{t(guide.requirement)}</span>
      </div>
      <p>{t(guide.description)}</p>
    </div>
    <Button variant="plain" className="om-capability-guide-action" onClick={() => {
      setOpen(false);
      onFillExample(t(guide.example));
    }}>
      <RemixIcon name="add-line" size={14} />{t('Fill example prompt')}
    </Button>
  </Popover>;
}
