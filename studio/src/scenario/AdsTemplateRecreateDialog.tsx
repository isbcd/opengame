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

const RATIO_META: Record<string, { css: string; zh: string; en: string }> = {
  '3:4': { css: '3 / 4', zh: '3:4 竖版主图', en: '3:4 Portrait' },
  '9:16': { css: '9 / 16', zh: '9:16 竖屏短视频', en: '9:16 Vertical' },
  '1:1': { css: '1 / 1', zh: '1:1 社媒方图', en: '1:1 Square' },
  '16:9': { css: '16 / 9', zh: '16:9 详情页 / 横屏', en: '16:9 Widescreen' },
};

const KIT_CARRIERS = [
  { ratio: '9:16', zh: '竖版短片', en: 'Short film', ko: '쇼츠 영상' },
  { ratio: '16:9', zh: '独立站商详页', en: 'Storefront page', ko: '상세페이지' },
  { ratio: '1.91:1', zh: '横幅 Banner', en: 'Wide banner', ko: '와이드 배너' },
  { ratio: '4:5', zh: '社媒信息流', en: 'Social feed', ko: '소셜 피드' },
  { ratio: '1:1', zh: '电商主图', en: 'Shelf hero', ko: '스토어 대표' },
  { ratio: '1:1', zh: '卖点信息图', en: 'Spec card', ko: '셀링포인트' },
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
 * Avoids duplicating the studio's product brief form — clicking the single CTA
 * carries only this visual style direction into Step 1 (放商品) without overwriting product fields.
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
  const { t, locale } = useI18n();
  const isZh = locale.toLowerCase().startsWith('zh');
  const isKo = locale.toLowerCase().startsWith('ko');
  const shownTemplateRef = useRef<string | null>(null);
  const isVideoTemplate = Boolean(template.previewVideo);
  const kitStyleTitle = (isVideoTemplate || MARKETPLACE_TEMPLATE_IDS.has(template.id))
    ? (isZh ? template.titleZh : template.titleEn)
    : formatKitStyleTitle(template, isZh);

  useEffect(() => {
    if (shownTemplateRef.current === template.id) return;
    shownTemplateRef.current = template.id;
    reportAdsRecreateModalShown(template.id);
  }, [template.id]);

  const aspect = initialAspect ?? template.aspect ?? '3:4';
  const ratioInfo = RATIO_META[aspect] ?? RATIO_META['3:4'];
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
          aria-label={isZh ? `视觉风格参考：${template.titleZh}` : `Style reference: ${template.titleEn}`}
        >
          {/* Left: Pure Unobstructed Artwork Preview */}
          <div className="om-ads-recreate-stage">
            <div className="om-ads-recreate-stage-canvas">
              <div
                className="om-ads-recreate-frame"
                data-ratio={aspect}
                style={{ aspectRatio: ratioInfo.css }}
              >
                {template.previewVideo ? (
                  <video
                    src={template.previewVideo}
                    poster={template.poster}
                    controls
                    autoPlay
                    loop
                    playsInline
                    aria-label={isZh ? template.titleZh : template.titleEn}
                  />
                ) : (
                  <img src={template.poster} alt={isZh ? template.titleZh : template.titleEn} />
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
                        ? (isZh ? 'TikTok 视频模板' : isKo ? 'TikTok 영상 템플릿' : 'TikTok Video')
                        : (isZh ? 'UGC 视频模板' : isKo ? 'UGC 영상 템플릿' : 'UGC Video')
                      : (isZh ? '全渠道套件风格' : isKo ? '전채널 키트 스타일' : 'Full-Kit Style')}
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
              {(isZh ? template.subZh : template.subEn) && (
                <p className="om-ads-style-preview-desc">
                  {isZh ? template.subZh : template.subEn}
                </p>
              )}

              {template.whyConvertsZh && (
                <p className="om-ads-recreate-note">
                  {isZh ? template.whyConvertsZh : template.whyConvertsEn}
                </p>
              )}

              <div className="om-ads-style-preview-kit-section">
                <span className="om-ads-style-preview-kit-label">
                  {isVideoTemplate
                    ? (isZh ? '全套套件将同步生成' : isKo ? '키트 생성 시 포함 구성' : 'Full kit includes')
                    : (isZh ? '按此风格同步生成 6 件套' : isKo ? '이 스타일로 함께 생성되는 6종' : 'Included in this 6-piece kit')}
                </span>
                <div className="om-ads-style-preview-carriers">
                  {KIT_CARRIERS.map(item => (
                    <span key={item.en} className="om-ads-style-preview-carrier">
                      <span className="om-ads-style-preview-carrier-ratio">{item.ratio}</span>
                      <span>{isZh ? item.zh : isKo ? item.ko : item.en}</span>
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
                <span>
                  {isZh
                    ? '按此风格生成全套 6 件 Kit'
                    : isKo
                      ? '이 스타일로 6종 키트 생성'
                      : 'Generate 6-piece kit'}
                </span>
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
                    ? (isZh ? '仅带入此提示词去视频生成' : isKo ? '이 프롬프트로 단일 영상 생성' : 'Open video generator only')
                    : (isZh ? '仅生成此单张素材' : isKo ? '이 단일 에셋만 생성' : 'Generate this single asset only')}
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
