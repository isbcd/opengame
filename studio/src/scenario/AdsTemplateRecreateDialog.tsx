import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { Button } from 'open-design-ui/button';
import type { AssetReference } from '../../../shared/asset-library';
import type { ScenarioId } from '../../../shared/scenarios';
import { useDialogBehavior } from '../components/ui/useDialogBehavior';
import { useI18n } from '../i18n/I18n';
import { RemixIcon } from '../icons/RemixIcons';
import '../motion/sceneDiscovery.css';
import { reportAdsClick, reportAdsDismiss, reportAdsRecreateModalShown } from './adsTracking';
import { resolveCuratedTemplateTrackingModality } from './adsTemplateLayout';
import { formatKitStyleTitle } from './adsKitStyleCatalog';
import type { CuratedAdTemplate } from './curatedAdTemplates';
import { MARKETPLACE_TEMPLATE_IDS } from './marketplaceImageTemplates';

const RATIO_META: Record<string, { css: string; portrait?: boolean }> = {
  '3:4': { css: '3 / 4', portrait: true },
  '9:16': { css: '9 / 16', portrait: true },
  '1:1': { css: '1 / 1' },
  '16:9': { css: '16 / 9' },
};

export type RecreateSinglePayload = {
  template: CuratedAdTemplate;
  brand: string;
  sellingPoint: string;
  priceTag: string;
  aspect: string;
  customProductPreview?: string | null;
  uploadedReference?: { reference: AssetReference; name: string } | null;
};

export type AdsTemplateDraft = {
  templateId: string;
  brand: string;
  sellingPoint: string;
  priceTag: string;
  selectedSpecId: string;
  sizePack: 'single' | 'multi-channel';
  uploadedReference: { reference: AssetReference; name: string } | null;
};

/**
 * Marketing Studio template preview lightbox — shares the frosted-glass
 * ModelHub / Community showcase lightbox visual language (`om-hub-lightbox`).
 */
export function AdsTemplateRecreateDialog({
  draft,
  template,
  initialAspect,
  currentIndex,
  totalCount,
  onStep,
  onClose,
  onCreateSingle,
  onUpgradeToKit,
}: {
  template: CuratedAdTemplate;
  initialAspect?: string;
  currentIndex?: number;
  totalCount?: number;
  onStep?: (delta: -1 | 1) => void;
  draft?: RefObject<AdsTemplateDraft | null>;
  onClose: () => void;
  onCreateSingle?: (payload: RecreateSinglePayload) => void;
  onUpgradeToKit: (scenarioId: ScenarioId, payload: RecreateSinglePayload) => void;
  onOpenSkill?: (skillId: string) => void;
}) {
  const { t, locale } = useI18n();
  const isZh = locale.toLowerCase().startsWith('zh');
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const shownTemplateRef = useRef<string | null>(null);
  const isVideoTemplate = Boolean(template.previewVideo) || template.createModality === 'video';
  const templateTrackingModality = resolveCuratedTemplateTrackingModality(template);
  const templateLegacyModality: 'image' | 'video' = templateTrackingModality === 'video' ? 'video' : 'image';
  const dismissWith = useCallback((reason: 'close_button' | 'backdrop' | 'escape_key') => {
    reportAdsDismiss('template_detail', reason, { templateId: template.id, modality: templateTrackingModality });
    onClose();
  }, [onClose, template.id, templateTrackingModality]);
  const dismissByEscape = useCallback(() => dismissWith('escape_key'), [dismissWith]);
  useDialogBehavior({ open: true, containerRef: dialogRef, onClose: dismissByEscape });
  const localizedTitle = t(template.titleEn);
  const kitStyleTitle = (isVideoTemplate || MARKETPLACE_TEMPLATE_IDS.has(template.id))
    ? localizedTitle
    : formatKitStyleTitle(template, t);

  const defaultPrompt = (isZh && template.promptZh)
    ? template.promptZh
    : (template.promptEn || (template.subEn ? t(template.subEn) : ''));
  const [promptText, setPromptText] = useState(defaultPrompt);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    setPromptText(defaultPrompt);
    setCopied(false);
  }, [template.id, defaultPrompt]);

  useEffect(() => {
    if (shownTemplateRef.current === template.id) return;
    shownTemplateRef.current = template.id;
    reportAdsRecreateModalShown(template.id, templateTrackingModality);
  }, [template.id, templateTrackingModality]);

  const canCycle = Boolean(onStep && totalCount && totalCount > 1);

  const stepShowcase = useCallback((delta: -1 | 1) => {
    reportAdsClick('ads_recreate', delta < 0 ? 'detail_previous' : 'detail_next', {
      templateId: template.id,
      modality: templateLegacyModality,
      workTypeHint: templateTrackingModality,
      ...(typeof currentIndex === 'number' ? { position: currentIndex } : {}),
    });
    onStep?.(delta);
  }, [currentIndex, onStep, template.id, templateLegacyModality, templateTrackingModality]);

  useEffect(() => {
    if (!canCycle) return;
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      const isEditing = target?.tagName === 'TEXTAREA' || target?.tagName === 'INPUT';
      if (isEditing) return;
      if (event.key === 'ArrowLeft') {
        event.preventDefault();
        stepShowcase(-1);
      } else if (event.key === 'ArrowRight') {
        event.preventDefault();
        stepShowcase(1);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [canCycle, stepShowcase]);

  const handleCopyPrompt = () => {
    if (!promptText.trim()) return;
    reportAdsClick('ads_recreate', 'copy_prompt', {
      templateId: template.id,
      modality: templateLegacyModality,
      workTypeHint: templateTrackingModality,
      promptEdited: promptText !== defaultPrompt,
    });
    void navigator.clipboard?.writeText(promptText).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    }).catch(() => {
      // fail-open: clipboard access may be restricted in non-HTTPS or denied browser contexts
    });
  };

  const aspect = initialAspect ?? template.aspect ?? '3:4';
  const displayRatio = isVideoTemplate ? '9:16' : aspect;
  const ratioInfo = RATIO_META[displayRatio] ?? RATIO_META['3:4'];
  const sourceChip = isVideoTemplate
    ? template.ugcTrack === 'tiktok'
      ? 'TikTok'
      : 'UGC'
    : template.brand || t('Marketing Kit');
  const indexLabel =
    typeof currentIndex === 'number' && currentIndex >= 0 && typeof totalCount === 'number' && totalCount > 0
      ? `${String(currentIndex + 1).padStart(2, '0')} / ${String(totalCount).padStart(2, '0')}`
      : sourceChip;

  const targetScenarioId: ScenarioId = template.scenarioId ?? 'black-friday';
  const promptWasEdited = promptText !== defaultPrompt;
  const styleOnlyPayload: RecreateSinglePayload = {
    template: {
      ...template,
      ...(promptWasEdited
        ? { promptZh: promptText, promptEn: promptText }
        : isZh
          ? { promptZh: promptText }
          : { promptEn: promptText }),
    },
    brand: '',
    sellingPoint: '',
    priceTag: '',
    aspect,
  };

  const modal = (
    <div
      ref={dialogRef}
      tabIndex={-1}
      className="om-hub-lightbox-backdrop om-ads-lightbox-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={t('Style reference: {title}', { title: kitStyleTitle })}
      onClick={event => {
        if (event.target === event.currentTarget) dismissWith('backdrop');
      }}
    >
      <div className="om-hub-lightbox-shell">
        {canCycle && (
          <Button
            type="button"
            variant="plain"
            className="om-hub-lightbox-nav"
            aria-label={t('Previous showcase')}
            onClick={() => stepShowcase(-1)}
          >
            <RemixIcon name="arrow-left-s-line" size={22} />
          </Button>
        )}

        <div className="om-hub-lightbox om-ads-lightbox">
          {template.poster && (
            <img
              className="om-hub-lightbox-aura"
              src={template.poster}
              alt=""
              aria-hidden="true"
            />
          )}

          <div className="om-hub-lightbox-stage">
            <div
              className="om-hub-lightbox-media"
              data-portrait={ratioInfo.portrait || undefined}
              style={{ aspectRatio: ratioInfo.css }}
            >
              {template.previewVideo ? (
                <video
                  key={template.id}
                  className="om-hub-lightbox-video"
                  src={template.previewVideo}
                  poster={template.poster}
                  controls
                  autoPlay
                  loop
                  playsInline
                  aria-label={localizedTitle}
                />
              ) : (
                <img src={template.poster} alt={localizedTitle} />
              )}
            </div>
          </div>

          <aside className="om-hub-lightbox-panel">
            <div className="om-hub-lightbox-top">
              <span className="om-hub-lightbox-index">{indexLabel}</span>
              <div className="om-hub-lightbox-top-actions">
                {canCycle && (
                  <div className="om-hub-lightbox-top-nav">
                    <Button
                      type="button"
                      variant="plain"
                      className="om-hub-lightbox-close"
                      aria-label={t('Previous showcase')}
                      onClick={() => stepShowcase(-1)}
                    >
                      <RemixIcon name="arrow-left-s-line" size={18} />
                    </Button>
                    <Button
                      type="button"
                      variant="plain"
                      className="om-hub-lightbox-close"
                      aria-label={t('Next showcase')}
                      onClick={() => stepShowcase(1)}
                    >
                      <RemixIcon name="arrow-right-s-line" size={18} />
                    </Button>
                  </div>
                )}
                <Button
                  type="button"
                  variant="plain"
                  className="om-hub-lightbox-close"
                  aria-label={t('Close')}
                  onClick={() => dismissWith('close_button')}
                >
                  <RemixIcon name="close-line" size={18} />
                </Button>
              </div>
            </div>

            <div className="om-hub-lightbox-heading">
              <h2 className="om-hub-lightbox-title">{kitStyleTitle}</h2>
              <div className="om-hub-lightbox-chips">
                <span>{sourceChip}</span>
                <span>{displayRatio}</span>
                <span>{t('6-piece kit')}</span>
              </div>
            </div>

            <div className="om-hub-lightbox-prompt-box">
              <div className="om-hub-lightbox-prompt-head">
                <span>{t('Prompt')}</span>
                <Button
                  type="button"
                  variant="plain"
                  className="om-hub-lightbox-copy"
                  onClick={handleCopyPrompt}
                >
                  <RemixIcon name={copied ? 'check-line' : 'file-copy-line'} size={13} />
                  <span>{copied ? t('Copied') : t('Copy')}</span>
                </Button>
              </div>
              <div
                className="om-hub-lightbox-prompt-field"
                onMouseDown={event => {
                  if (event.target === event.currentTarget) {
                    event.preventDefault();
                    event.currentTarget.querySelector('textarea')?.focus();
                  }
                }}
              >
                <textarea
                  className="om-hub-lightbox-prompt"
                  value={promptText}
                  onChange={event => setPromptText(event.target.value)}
                  rows={6}
                  aria-label={t('Prompt')}
                />
              </div>
            </div>

            <div className="om-hub-lightbox-actions om-ads-lightbox-actions">
              <Button
                type="button"
                variant="plain"
                className="om-hub-lightbox-cta om-ads-recreate-primary"
                onClick={() => {
                  reportAdsClick('ads_recreate', 'open_studio', {
                    templateId: template.id,
                    sceneId: targetScenarioId,
                    templateAction: 'recreate_submit',
                    modality: isVideoTemplate ? 'video' : 'image',
                    workTypeHint: templateTrackingModality,
                    promptEdited: promptWasEdited,
                  });
                  if (draft) draft.current = null;
                  onUpgradeToKit(targetScenarioId, styleOnlyPayload);
                }}
              >
                <span>{t('Remix this look')}</span>
              </Button>
              {onCreateSingle && (
                <Button
                  type="button"
                  variant="plain"
                  className="om-ads-lightbox-secondary"
                  onClick={() => {
                    reportAdsClick('ads_recreate', 'start_use', {
                      templateId: template.id,
                      sceneId: targetScenarioId,
                      templateAction: 'open_edit',
                      modality: isVideoTemplate && template.createModality === 'video' ? 'video' : 'image',
                      workTypeHint: templateTrackingModality,
                      promptEdited: promptWasEdited,
                    });
                    onCreateSingle({
                      ...styleOnlyPayload,
                      brand: template.brand,
                    });
                  }}
                >
                  {isVideoTemplate && template.createModality === 'video'
                    ? t('Open video generator only')
                    : t('Generate this single asset only')}
                </Button>
              )}
            </div>
          </aside>
        </div>

        {canCycle && (
          <Button
            type="button"
            variant="plain"
            className="om-hub-lightbox-nav"
            aria-label={t('Next showcase')}
            onClick={() => stepShowcase(1)}
          >
            <RemixIcon name="arrow-right-s-line" size={22} />
          </Button>
        )}
      </div>
    </div>
  );

  return typeof document !== 'undefined' ? createPortal(modal, document.body) : modal;
}
