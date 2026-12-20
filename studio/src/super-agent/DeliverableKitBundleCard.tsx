import { useCallback, useMemo, useState } from 'react';
import { Button } from 'open-design-ui/button';
import type { SuperAgentArtifact } from '../../../shared/super-agent';
import { useI18n } from '../i18n/I18n';
import { RemixIcon } from '../icons/RemixIcons';
import {
  ArtifactDeliverableCard,
  artifactDeliverableMeta,
  safeFilenameSlug,
  triggerFetchDownload,
  type ArtifactDeliverableCardProps,
} from './ArtifactDeliverableCard';
import { resolveArtifactMediaUrl } from './MediaPreviewLightbox';
import { SupportingAssetsSection } from './SupportingAssetsSection';
import './deliverableKitBundle.css';

function isZipBundleArtifact(artifact: SuperAgentArtifact): boolean {
  if (artifact.kind !== 'workspace-file' || !artifact.downloadUrl) return false;
  const lower = (artifact.filePath ?? artifact.title).toLowerCase();
  return lower.endsWith('.zip');
}

/**
 * Activates the unified 1-click Full-Kit Bundle Card when a turn delivers
 * a multi-deliverable kit (e.g. Marketing Studio full kit with a ZIP package
 * or cross-modality landing page + motion video deliverables).
 */
export function shouldRenderDeliverableKitBundle(
  heroDeliverables: SuperAgentArtifact[],
): boolean {
  if (heroDeliverables.length < 2) return false;
  const hasZip = heroDeliverables.some(isZipBundleArtifact);
  const hasDesign = heroDeliverables.some(a => a.kind === 'design-project' || a.kind === 'web');
  const hasMotion = heroDeliverables.some(a => a.kind === 'motion-project' || a.kind === 'motion-export');
  const hasPrimary = hasDesign || hasMotion || heroDeliverables.some(a => a.kind === 'game-project');
  if (hasZip && hasPrimary) return true;
  return hasDesign && hasMotion;
}

export type DeliverablesTurnGroupProps = Omit<
  ArtifactDeliverableCardProps,
  'artifact' | 'previewGallery' | 'layout' | 'isActiveInViewer'
> & {
  deliverableArtifacts: SuperAgentArtifact[];
  heroDeliverables: SuperAgentArtifact[];
  supportingAssets: SuperAgentArtifact[];
  heroPreviewGallery: SuperAgentArtifact[];
  useHeroSingleLayout: boolean;
  chatTitle?: string;
  activeViewerArtifactId?: string | null;
};

function DeliverableKitBundleCard({
  heroDeliverables,
  supportingAssets,
  chatTitle,
  activeViewerArtifactId,
  onOpenArtifactId,
  onNotify,
  onOpenInDesignStudio,
  onOpenInMotionStudio,
}: {
  heroDeliverables: SuperAgentArtifact[];
  supportingAssets: SuperAgentArtifact[];
  chatTitle?: string;
  activeViewerArtifactId?: string | null;
  onOpenArtifactId: (artifactId: string) => void;
  onNotify?: (message: string, tone?: 'info' | 'error') => void;
  onOpenInDesignStudio?: (projectId: string) => void;
  onOpenInMotionStudio?: (projectId: string) => void;
}) {
  const { t } = useI18n();
  const [downloadingZip, setDownloadingZip] = useState(false);

  const zipArtifact = useMemo(
    () => heroDeliverables.find(isZipBundleArtifact) ?? null,
    [heroDeliverables],
  );
  const listedDeliverables = useMemo(
    () => (zipArtifact ? heroDeliverables.filter(item => item.id !== zipArtifact.id) : heroDeliverables),
    [heroDeliverables, zipArtifact],
  );
  const visualThumbs = useMemo(() => {
    const candidates = supportingAssets.filter(
      item => item.kind === 'asset-image' || item.kind === 'asset-video',
    );
    const items: { artifact: SuperAgentArtifact; url: string; isVideo: boolean }[] = [];
    for (const artifact of candidates) {
      const url = resolveArtifactMediaUrl(artifact);
      if (url) {
        items.push({ artifact, url, isVideo: artifact.kind === 'asset-video' });
      }
    }
    return items;
  }, [supportingAssets]);

  const primaryProject = listedDeliverables[0] ?? heroDeliverables[0];
  const kitTitle = chatTitle?.trim() || primaryProject?.title || t('Full-channel kit');
  const totalAssets = listedDeliverables.length + supportingAssets.length;

  const editableProject = useMemo(
    () => listedDeliverables.find(
      item => (item.kind === 'design-project' || item.kind === 'motion-project') && Boolean(item.projectId),
    ) ?? null,
    [listedDeliverables],
  );

  const handleDownloadZip = useCallback(async () => {
    if (!zipArtifact?.downloadUrl || downloadingZip) return;
    setDownloadingZip(true);
    try {
      const fallback = zipArtifact.title.toLowerCase().endsWith('.zip')
        ? zipArtifact.title
        : `${safeFilenameSlug(kitTitle, zipArtifact.id)}.zip`;
      const filename = await triggerFetchDownload(zipArtifact.downloadUrl, fallback);
      onNotify?.(t('Downloaded {name}', { name: filename }), 'info');
    } catch (error) {
      onNotify?.(error instanceof Error ? error.message : t('Download failed'), 'error');
    } finally {
      setDownloadingZip(false);
    }
  }, [downloadingZip, kitTitle, onNotify, t, zipArtifact]);

  const handleOpenEditor = useCallback((artifact: SuperAgentArtifact) => {
    if (!artifact.projectId) {
      onOpenArtifactId(artifact.id);
      return;
    }
    if (artifact.kind === 'design-project' && onOpenInDesignStudio) {
      onOpenInDesignStudio(artifact.projectId);
      return;
    }
    if (artifact.kind === 'motion-project' && onOpenInMotionStudio) {
      onOpenInMotionStudio(artifact.projectId);
      return;
    }
    onOpenArtifactId(artifact.id);
  }, [onOpenArtifactId, onOpenInDesignStudio, onOpenInMotionStudio]);

  return (
    <section
      className="om-sa-kit-bundle"
      data-kit-bundle-card=""
      aria-label={t('Full-kit deliverables')}
    >
      <header className="om-sa-kit-bundle-head">
        <div className="om-sa-kit-bundle-status">
          <span className="om-sa-kit-bundle-dot" aria-hidden="true" />
          <span className="om-sa-kit-bundle-eyebrow">{t('Full kit ready')}</span>
          <span className="om-sa-kit-bundle-count">
            {t('{count} deliverables', { count: totalAssets })}
          </span>
        </div>
        <h3 className="om-sa-kit-bundle-title" title={kitTitle}>{kitTitle}</h3>
      </header>

      {visualThumbs.length > 0 && (
        <div className="om-sa-kit-bundle-thumbs" aria-label={t('Kit visual previews')}>
          {visualThumbs.slice(0, 4).map((entry, index) => {
            const extraCount = index === 3 && visualThumbs.length > 4 ? visualThumbs.length - 4 : 0;
            return (
              <Button
                key={entry.artifact.id}
                type="button"
                variant="plain"
                className="om-sa-kit-bundle-thumb"
                aria-label={entry.artifact.title}
                onClick={() => onOpenArtifactId(entry.artifact.id)}
              >
                {entry.isVideo ? (
                  <video src={entry.url} muted playsInline preload="metadata" />
                ) : (
                  <img src={entry.url} alt="" loading="lazy" decoding="async" />
                )}
                {entry.isVideo && !extraCount && (
                  <span className="om-sa-kit-bundle-thumb-play" aria-hidden="true">
                    <RemixIcon name="play-fill" size={10} />
                  </span>
                )}
                {extraCount > 0 && (
                  <span className="om-sa-kit-bundle-thumb-more">+{extraCount}</span>
                )}
              </Button>
            );
          })}
        </div>
      )}

      <div className="om-sa-kit-bundle-list" role="list">
        {listedDeliverables.map(artifact => {
          const meta = artifactDeliverableMeta(artifact);
          const isActive = Boolean(activeViewerArtifactId && activeViewerArtifactId === artifact.id);
          const isEditable =
            (artifact.kind === 'design-project' && Boolean(artifact.projectId && onOpenInDesignStudio))
            || (artifact.kind === 'motion-project' && Boolean(artifact.projectId && onOpenInMotionStudio));
          return (
            <div
              key={artifact.id}
              role="listitem"
              className="om-sa-kit-bundle-row"
              data-kind={artifact.kind}
              data-artifact-id={artifact.id}
              data-active={isActive ? 'true' : undefined}
            >
              <Button
                type="button"
                variant="plain"
                className="om-sa-kit-bundle-row-main"
                onClick={() => onOpenArtifactId(artifact.id)}
              >
                <span className="om-sa-kit-bundle-row-icon" data-tone={meta.tone} aria-hidden="true">
                  <RemixIcon name={meta.icon} size={15} />
                </span>
                <span className="om-sa-kit-bundle-row-copy">
                  <strong title={artifact.title}>{artifact.title}</strong>
                  <span>{t(meta.typeLabel)}</span>
                </span>
                <span className="om-sa-kit-bundle-row-state">
                  {isActive ? (
                    <span className="om-sa-kit-bundle-previewing">
                      <RemixIcon name="check-line" size={12} aria-hidden="true" />
                      <span>{t('Previewing')}</span>
                    </span>
                  ) : (
                    <RemixIcon name="arrow-right-s-line" size={15} className="om-sa-kit-bundle-chevron" aria-hidden="true" />
                  )}
                </span>
              </Button>
              {isEditable && (
                <Button
                  type="button"
                  variant="plain"
                  className="om-sa-kit-bundle-row-edit"
                  aria-label={`${t('Open editor')}: ${artifact.title}`}
                  onClick={() => handleOpenEditor(artifact)}
                >
                  <RemixIcon name="external-link-line" size={13} aria-hidden="true" />
                </Button>
              )}
            </div>
          );
        })}
      </div>

      <footer className="om-sa-kit-bundle-actions">
        {zipArtifact?.downloadUrl ? (
          <Button
            type="button"
            variant="primary"
            size="sm"
            className="om-sa-kit-bundle-primary"
            loading={downloadingZip}
            disabled={downloadingZip}
            onClick={() => void handleDownloadZip()}
          >
            <RemixIcon name="download-2-line" size={14} aria-hidden="true" />
            <span>{downloadingZip ? t('Downloading…') : t('Download full kit (ZIP)')}</span>
          </Button>
        ) : primaryProject ? (
          <Button
            type="button"
            variant="primary"
            size="sm"
            className="om-sa-kit-bundle-primary"
            onClick={() => onOpenArtifactId(primaryProject.id)}
          >
            <RemixIcon name="eye-line" size={14} aria-hidden="true" />
            <span>{t('Preview kit')}</span>
          </Button>
        ) : null}

        {editableProject && (
          <Button
            type="button"
            variant="plain"
            size="sm"
            className="om-sa-kit-bundle-secondary"
            onClick={() => handleOpenEditor(editableProject)}
          >
            <RemixIcon name="layout-line" size={13} aria-hidden="true" />
            <span>{t('Open editor')}</span>
          </Button>
        )}
      </footer>
    </section>
  );
}

export function DeliverablesTurnGroup({
  deliverableArtifacts,
  heroDeliverables,
  supportingAssets,
  heroPreviewGallery,
  useHeroSingleLayout,
  chatId,
  chatTitle,
  activeViewerArtifactId,
  onOpenArtifactId,
  onCopyText,
  onNotify,
  onOpenAccountSettings,
  onOpenInDesignStudio,
  onOpenInMotionStudio,
  onOpenInAssets,
  onOpenInBrandKit,
}: DeliverablesTurnGroupProps) {
  if (deliverableArtifacts.length === 0) return null;
  const useKitBundle = shouldRenderDeliverableKitBundle(heroDeliverables);

  return (
    <div
      className="om-sa-deliverables-group"
      data-layout={useHeroSingleLayout ? 'hero' : useKitBundle ? 'kit-bundle' : undefined}
    >
      {useKitBundle ? (
        <DeliverableKitBundleCard
          heroDeliverables={heroDeliverables}
          supportingAssets={supportingAssets}
          chatTitle={chatTitle}
          activeViewerArtifactId={activeViewerArtifactId}
          onOpenArtifactId={onOpenArtifactId}
          onNotify={onNotify}
          onOpenInDesignStudio={onOpenInDesignStudio}
          onOpenInMotionStudio={onOpenInMotionStudio}
        />
      ) : heroDeliverables.length > 0 ? (
        <div
          className="om-sa-deliverables"
          data-count={heroDeliverables.length === 1 ? 'single' : 'multi'}
          data-layout={useHeroSingleLayout ? 'hero' : undefined}
        >
          {heroDeliverables.map(artifact => (
            <ArtifactDeliverableCard
              key={artifact.id}
              artifact={artifact}
              previewGallery={heroPreviewGallery}
              chatId={chatId}
              layout={useHeroSingleLayout ? 'hero' : 'default'}
              isActiveInViewer={Boolean(activeViewerArtifactId && activeViewerArtifactId === artifact.id)}
              onOpenArtifactId={onOpenArtifactId}
              onCopyText={onCopyText}
              onNotify={onNotify}
              onOpenAccountSettings={onOpenAccountSettings}
              onOpenInDesignStudio={onOpenInDesignStudio}
              onOpenInMotionStudio={onOpenInMotionStudio}
              onOpenInAssets={onOpenInAssets}
              onOpenInBrandKit={onOpenInBrandKit}
            />
          ))}
        </div>
      ) : null}

      {supportingAssets.length > 0 && (
        <SupportingAssetsSection
          assets={supportingAssets}
          onOpenArtifactId={onOpenArtifactId}
          onNotify={onNotify}
          onOpenInAssets={onOpenInAssets}
        />
      )}
    </div>
  );
}
