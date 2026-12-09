import './sceneDiscovery.css';
import { Button } from 'open-design-ui/button';
import { useEffect } from 'react';
import { useI18n } from '../i18n/I18n';
import { ensureLocaleNamespaces } from '../i18n/messages';
import { RemixIcon } from '../icons/RemixIcons';
import { findMediaStudio } from '../../../shared/studio-catalog';
import { studioDestination } from './creativeStudios';
import {
  isMediaShowcaseHubId,
  mediaShowcaseHubsForModality,
  type MediaShowcaseHubId,
  type MediaShowcaseHubTarget,
  type MediaShowcaseModality,
} from './mediaHubTargets';
import { findModelHub, type ModelHub } from './modelHubs';
import { aspectRatioLabel, ModelShowcaseGallery, type ShowcaseCaseEntry } from './ModelShowcaseGallery';
import { ModelAvatar } from './settingsPrimitives';

const cinemaTextToVideo = studioDestination(findMediaStudio('cinema')!, 'text-to-video');

function parseVideoRatio(ratio: string): number {
  const [w, h] = ratio.split('/').map(Number);
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return 16 / 9;
  return Math.max(0.56, Math.min(2.35, w / h));
}

function hubShowcaseEntries(hub: ModelHub, target: MediaShowcaseHubTarget, isZh: boolean): ShowcaseCaseEntry[] {
  if (hub.cases?.length) {
    return hub.cases.map(item => ({
      ...item,
      sourceModelLabel: hub.latestModel,
      sourceHubId: target.id,
    }));
  }
  if (!hub.videos.length) return [];
  return [...hub.videos]
    .sort((a, b) => b.views - a.views)
    .map(video => ({
      id: `${hub.id}-${video.id}`,
      title: video.title,
      tag: video.category,
      poster: video.poster,
      video: video.video,
      videoHd: video.source,
      author: video.author,
      sourceUrl: video.post,
      aspectRatio: parseVideoRatio(video.ratio),
      durationSec: video.duration,
      prompt: isZh ? (video.notes || video.notesEn || video.title) : (video.notesEn || video.notes || video.title),
      destination: cinemaTextToVideo,
      sourceModelLabel: hub.latestModel,
      sourceHubId: target.id,
    }));
}

export interface StudioCommunityShowcaseProps {
  modality: MediaShowcaseModality;
  selectedHubId: MediaShowcaseHubId | null;
  onSelectHub: (hubId: MediaShowcaseHubId | null) => void;
  onRemix: (item: ShowcaseCaseEntry, promptText: string, sourceHubId: MediaShowcaseHubId | null, aspectLabel: string) => void;
  onToast?: (message: string, tone: 'info' | 'error') => void;
}

function interleaveCaseLists(lists: readonly (readonly ShowcaseCaseEntry[])[]): ShowcaseCaseEntry[] {
  const maxLength = Math.max(0, ...lists.map(list => list.length));
  const combined: ShowcaseCaseEntry[] = [];
  for (let index = 0; index < maxLength; index++) {
    for (const list of lists) {
      if (index < list.length) combined.push(list[index]);
    }
  }
  return combined;
}

/**
 * In-studio model showcase browser rendered under the Community tab for Image
 * and Video generators, paired directly with the live floating dock / sidebar.
 */
export function StudioCommunityShowcase({
  modality,
  selectedHubId,
  onSelectHub,
  onRemix,
  onToast,
}: StudioCommunityShowcaseProps) {
  const { t, locale } = useI18n();

  useEffect(() => {
    if (locale) void ensureLocaleNamespaces(locale, ['model-hub']);
  }, [locale]);

  const targets = mediaShowcaseHubsForModality(modality);
  const selectedTarget = selectedHubId ? targets.find(item => item.id === selectedHubId) : undefined;
  const selectedHub = selectedTarget ? findModelHub(selectedTarget.id) : undefined;

  const isZh = (locale ?? '').toLowerCase().startsWith('zh');
  const modelHubsForModality = targets
    .map(target => ({ target, hub: findModelHub(target.id) }))
    .filter((entry): entry is { target: typeof targets[number]; hub: NonNullable<ReturnType<typeof findModelHub>> } => Boolean(entry.hub));

  const combinedCases = interleaveCaseLists(
    modelHubsForModality.map(({ target, hub }) => hubShowcaseEntries(hub, target, isZh)),
  );

  const cases: readonly ShowcaseCaseEntry[] = selectedHub && selectedTarget
    ? hubShowcaseEntries(selectedHub, selectedTarget, isZh)
    : combinedCases;

  const modelNames = modelHubsForModality.map(entry => entry.hub.latestModel).join(' · ');
  const galleryKey = selectedHub ? `studio-community-${selectedHub.id}` : `studio-community-${modality}-all`;
  const title = selectedHub
    ? selectedHub.latestModel
    : t(modality === 'image' ? 'Image Community' : 'Video Community');
  const summary = selectedHub
    ? t(selectedHub.summary)
    : t('Explore ready-to-remix works and prompts across {models}.', { models: modelNames });
  const defaultModelLabel = selectedHub
    ? selectedHub.latestModel
    : modelHubsForModality[0]?.hub.latestModel ?? title;

  const modelSwitcher = (
    <div className="om-studio-community-bar">
      <div className="om-studio-community-models" role="tablist" aria-label={t('Community models')}>
        <Button
          type="button"
          variant="plain"
          role="tab"
          aria-selected={!selectedTarget}
          className="om-studio-community-model-tab"
          data-active={!selectedTarget ? 'true' : undefined}
          onClick={() => onSelectHub(null)}
        >
          <RemixIcon name="apps-2-line" size={14} />
          <span>{t('All models')}</span>
        </Button>
        {modelHubsForModality.map(({ target, hub }) => {
          const active = selectedTarget?.id === target.id;
          const avatarModelId = target.id === 'happywan' ? 'wan' : target.id;
          return (
            <Button
              key={target.id}
              type="button"
              variant="plain"
              role="tab"
              aria-selected={active}
              className="om-studio-community-model-tab"
              data-active={active ? 'true' : undefined}
              onClick={() => onSelectHub(target.id)}
            >
              <ModelAvatar name={hub.latestModel} modelId={avatarModelId} preferMark />
              <span>{hub.latestModel}</span>
            </Button>
          );
        })}
      </div>
    </div>
  );

  return (
    <div className="om-studio-community" data-modality={modality} data-hub={selectedTarget?.id ?? 'all'}>
      <ModelShowcaseGallery
        galleryKey={galleryKey}
        title={title}
        summary={summary}
        defaultModelLabel={defaultModelLabel}
        cases={cases}
        emptyKind={modality}
        headingLevel={2}
        topSlot={modelSwitcher}
        showCardModelBadge={!selectedTarget}
        onToast={onToast}
        onRemix={(item, promptText) => {
          const itemHub = item.sourceHubId && isMediaShowcaseHubId(item.sourceHubId)
            ? item.sourceHubId
            : selectedTarget?.id ?? null;
          onRemix(item, promptText, itemHub, aspectRatioLabel(item.aspectRatio));
        }}
      />
    </div>
  );
}
