import { useEffect, useRef, type RefObject } from 'react';
import { Dialog } from '@base-ui/react/dialog';
import { Button } from 'open-design-ui/button';
import { IconButton } from 'open-design-ui/icon-button';
import type { AssetReference } from '../../../shared/asset-library';
import type { ScenarioId } from '../../../shared/scenarios';
import { useI18n } from '../i18n/I18n';
import { RemixIcon } from '../icons/RemixIcons';
import { reportAdsClick, reportAdsRecreateModalShown } from './adsTracking';
import { formatKitStyleTitle } from './adsKitStyleCatalog';
import type { CuratedAdTemplate } from './curatedAdTemplates';
import { MARKETPLACE_TEMPLATE_IDS } from './marketplaceImageTemplates';

const RATIO_CSS: Record<string, string> = {
  '3:4': '3 / 4',
  '9:16': '9 / 16',
  '1:1': '1 / 1',
  '16:9': '16 / 9',
};

const KIT_CARRIERS = [
  { ratio: '9:16', labelKey: 'Short film' },
  { ratio: '16:9', labelKey: 'Storefront page' },
  { ratio: '1.91:1', labelKey: 'Wide banner' },
  { ratio: '4:5', labelKey: 'Social feed' },
  { ratio: '1:1', labelKey: 'Shelf hero' },
  { ratio: '1:1', labelKey: 'Spec card' },
] as const;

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
 * Lightweight visual style reference preview modal.
 * Carries only this visual style direction into the Home composer without overwriting product fields.
 */
export function AdsTemplateRecreateDialog({
  draft,
  template,
  initialAspect,
  onClose,
  onCreateSingle,
  onUpgradeToKit,
}: {
  template: CuratedAdTemplate;
  initialAspect?: string;
  draft?: RefObject<AdsTemplateDraft | null>;
  onClose: () => void;
  onCreateSingle?: (payload: RecreateSinglePayload) => void;
  onUpgradeToKit: (scenarioId: ScenarioId, payload: RecreateSinglePayload) => void;
  onOpenSkill?: (skillId: string) => void;
}) {
  const { t } = useI18n();
  const shownTemplateRef = useRef<string | null>(null);
  const isVideoTemplate = Boolean(template.previewVideo);
  const localizedTitle = t(template.titleEn);
  const localizedSub = template.subEn ? t(template.subEn) : '';
  const localizedWhy = template.whyConvertsEn ? t(template.whyConvertsEn) : '';
  const kitStyleTitle = (isVideoTemplate || MARKETPLACE_TEMPLATE_IDS.has(template.id))
    ? localizedTitle
    : formatKitStyleTitle(template, t);

  useEffect(() => {
    if (shownTemplateRef.current === template.id) return;
    shownTemplateRef.current = template.id;
    reportAdsRecreateModalShown(template.id);
  }, [template.id]);

  const aspect = initialAspect ?? template.aspect ?? '3:4';
  const ratioCss = RATIO_CSS[aspect] ?? RATIO_CSS['3:4'];
  const targetScenarioId: ScenarioId = template.scenarioId ?? 'black-friday';
  const styleOnlyPayload: RecreateSinglePayload = {
    template,
    brand: '',
    sellingPoint: '',
    priceTag: '',
    aspect,
  };

  return (
    <Dialog.Root open onOpenChange={open => { if (!open) onClose(); }}>
      <Dialog.Portal>
        <Dialog.Backdrop forceRender className="hf-overlay-backdrop om-ads-recreate-backdrop" />
        <Dialog.Popup
          className="om-ads-recreate-dialog om-ads-recreate-dialog--style-preview"
          aria-label={t('Style reference: {title}', { title: kitStyleTitle })}
        >
          {/* Left: Pure Unobstructed Artwork Preview */}
          <div className="om-ads-recreate-stage">
            <div className="om-ads-recreate-stage-canvas">
              <div
                className="om-ads-recreate-frame"
                data-ratio={aspect}
                style={{ aspectRatio: ratioCss }}
              >
                {template.previewVideo ? (
                  <video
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
          </div>

          {/* Right: Editorial Style Summary + Clean Pill Actions */}
          <div className="om-ads-recreate-panel om-ads-style-preview-panel">
            <header className="om-ads-recreate-head om-ads-style-preview-head">
              <div className="om-ads-style-preview-head-copy">
                <div className="om-ads-style-preview-meta">
                  <span className="om-ads-style-preview-eyebrow">
                    {isVideoTemplate
                      ? template.ugcTrack === 'tiktok'
                        ? t('TikTok Video')
                        : t('UGC Video')
                      : t('Full-Kit Style')}
                  </span>
                  {template.brand && (
                    <>
                      <span className="om-ads-style-preview-dot" aria-hidden="true" />
                      <span className="om-ads-style-preview-brand">{template.brand}</span>
                    </>
                  )}
                  <span className="om-ads-style-preview-dot" aria-hidden="true" />
                  <span className="om-ads-style-preview-ratio">
                    {isVideoTemplate ? '9:16' : aspect}
                  </span>
                </div>
                <h2 className="om-ads-recreate-title om-ads-style-preview-title">
                  {kitStyleTitle}
                </h2>
              </div>
              <IconButton
                className="om-ads-style-preview-close"
                aria-label={t('Close')}
                icon={<RemixIcon name="close-line" size={16} />}
                onClick={onClose}
              />
            </header>

            <div className="om-ads-style-preview-body">
              {localizedSub && (
                <p className="om-ads-style-preview-desc">{localizedSub}</p>
              )}

              {localizedWhy && (
                <p className="om-ads-recreate-note">{localizedWhy}</p>
              )}

              <div className="om-ads-style-preview-kit-section">
                <span className="om-ads-style-preview-kit-label">
                  {isVideoTemplate ? t('Full kit includes') : t('Included in this 6-piece kit')}
                </span>
                <div className="om-ads-style-preview-carriers">
                  {KIT_CARRIERS.map(item => (
                    <span key={item.labelKey} className="om-ads-style-preview-carrier">
                      <span className="om-ads-style-preview-carrier-ratio">{item.ratio}</span>
                      <span>{t(item.labelKey)}</span>
                    </span>
                  ))}
                </div>
              </div>
            </div>

            <div className="om-ads-recreate-actions om-ads-style-preview-actions">
              <Button
                type="button"
                size="lg"
                variant="primary"
                className="om-ads-recreate-primary om-ads-style-preview-primary"
                onClick={() => {
                  reportAdsClick('ads_recreate', 'open_studio', {
                    templateId: template.id,
                    sceneId: targetScenarioId,
                  });
                  if (draft) draft.current = null;
                  onUpgradeToKit(targetScenarioId, styleOnlyPayload);
                }}
              >
                <span>{t('Generate 6-piece kit')}</span>
                <RemixIcon name="arrow-right-line" size={15} />
              </Button>
              {onCreateSingle && (
                <Button
                  variant="plain"
                  type="button"
                  className="om-ads-recreate-secondary-link om-ads-style-preview-secondary"
                  onClick={() => {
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
              <p className="om-ads-style-preview-hint">
                {t('Only carries this visual direction — paste your product link or photo next.')}
              </p>
            </div>
          </div>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
