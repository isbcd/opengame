// Tracking reporters for Ads Studio (/studios/ads, /scenarios, recreate modal and 3-step workbench).
// Follows OpenMotion's closed-schema page_name + area + element convention (see tracking/INTEGRATION.md).
// Never sends prompts, product URLs, brand names, selling points, file names, or raw error messages.
import { embeddedView, newTrackingId, optionId, send, slugField, type Fields } from '../motion/reporting';
import {
  trackV2ElementClicked,
  trackV2ElementViewed,
} from '../motion/trackingV2';
import { sanitizeSnakeEnum, sanitizeV2EntityId } from '../../../tracking/v2/contract';

type Click = Fields<'ui_click'>;
export type AdsArea = Extract<
  Click['area'],
  'ads_hero' | 'ads_kits' | 'ads_templates' | 'ads_recreate' | 'ads_workbench'
>;

const ADS_PAGE = { page_name: 'creative_studio', studio_id: 'ads' } as const;

const ADS_V2_OPTION_ALIASES: Readonly<Record<string, string>> = {
  'bf-studio': 'style_studio',
  bf_studio: 'style_studio',
  'bf-luxury': 'style_luxury',
  bf_luxury: 'style_luxury',
  'bf-bold': 'style_bold',
  bf_bold: 'style_bold',
  'bf-lifestyle': 'style_lifestyle',
  bf_lifestyle: 'style_lifestyle',
  'black-friday': 'marketing_campaign',
  black_friday: 'marketing_campaign',
};

function toAdsV2Option(raw?: string): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim().toLowerCase();
  const mapped = ADS_V2_OPTION_ALIASES[trimmed] ?? raw;
  return sanitizeSnakeEnum(mapped);
}

/** One page_view per Ads Studio hub activation (v2 page_viewed is centralized in WorkspaceFrame.tsx). */
export function reportAdsHubPageView(hasProject: boolean): void {
  send('page_view', {
    ...ADS_PAGE,
    view_id: newTrackingId(),
    embedded: embeddedView(),
    has_project: hasProject,
  });
}

/** One page_view per Ads Studio 3-step workbench activation, tagged with the scenario slug. */
export function reportAdsWorkbenchPageView(scenarioId: string, hasProject: boolean): void {
  send('page_view', {
    ...ADS_PAGE,
    view_id: newTrackingId(),
    embedded: embeddedView(),
    has_project: hasProject,
    ...slugField('scene_id', scenarioId),
  });
}

/** One surface_view when the "Recreate this template" modal opens for a curated template slug. */
export function reportAdsRecreateModalShown(templateId: string): void {
  send('surface_view', {
    ...ADS_PAGE,
    area: 'ads_recreate',
    element: 'modal',
    ...slugField('template_id', templateId),
  });
  const validTemplateId = sanitizeV2EntityId(templateId);
  trackV2ElementViewed({
    page: 'template_detail',
    area: 'template_detail',
    element: 'detail',
    ...(validTemplateId ? { template_id: validTemplateId } : {}),
  }, {
    viewKey: `ads_recreate:${validTemplateId ?? 'default'}`,
    studio: 'motion',
  });
}

/** One surface_view when an OpenAds workbench modal or preview detail opens (closed slug only). */
export function reportAdsWorkbenchSurfaceShown(
  element: 'modal' | 'detail',
  filterValue?: string,
  sceneId?: string,
): void {
  send('surface_view', {
    ...ADS_PAGE,
    area: 'ads_workbench',
    element,
    ...slugField('scene_id', sceneId),
    ...(filterValue === undefined ? {} : optionId(filterValue)),
  });
  trackV2ElementViewed({
    page: 'studio',
    area: 'modal',
    element: element === 'detail' ? 'detail' : 'open',
  }, {
    viewKey: `ads_workbench:${element}:${sanitizeSnakeEnum(filterValue) ?? sanitizeSnakeEnum(sceneId) ?? 'default'}`,
    studio: 'motion',
  });
}

export type AdsClickFields = {
  sceneId?: string;
  templateId?: string;
  filter?: string;
  filterValue?: string;
  position?: number;
  chapterIndex?: number;
  modality?: Click['modality'];
  templateAction?: Click['template_action'];
  promptEdited?: boolean;
};

/** Intentional Ads Studio UI interaction, limited to catalogue slugs, indices, and booleans. */
export function reportAdsClick(
  area: AdsArea,
  element: Click['element'],
  fields: AdsClickFields = {},
): void {
  const {
    sceneId,
    templateId,
    filter,
    filterValue,
    position,
    chapterIndex,
    modality,
    templateAction,
    promptEdited,
  } = fields;
  const resolvedFilter = filterValue ?? filter;
  send('ui_click', {
    ...ADS_PAGE,
    area,
    element,
    ...slugField('scene_id', sceneId),
    ...slugField('template_id', templateId),
    ...(resolvedFilter === undefined ? {} : optionId(resolvedFilter)),
    ...(position === undefined ? {} : { position: Math.max(0, Math.floor(position)) }),
    ...(chapterIndex === undefined ? {} : { chapter_index: Math.max(0, Math.floor(chapterIndex)) }),
    ...(modality ? { modality } : {}),
    ...(templateAction ? { template_action: templateAction } : {}),
    ...(promptEdited === undefined ? {} : { prompt_edited: promptEdited }),
  });
  const v2Area =
    area === 'ads_recreate'
      ? 'template_detail'
      : area === 'ads_templates'
        ? 'template_library'
        : area === 'ads_hero'
          ? 'composer'
          : 'studio_toolbar';
  const v2Element =
    area === 'ads_recreate' && element === 'open_studio'
      ? 'recreate_template'
      : (sanitizeSnakeEnum(element) ?? 'other');
  const validTemplateId = sanitizeV2EntityId(templateId);
  const optionValue = toAdsV2Option(resolvedFilter ?? templateAction ?? sceneId);
  const v2Position = position === undefined ? undefined : Math.max(0, Math.floor(position)) + 1;
  trackV2ElementClicked({
    page: area === 'ads_recreate' ? 'template_detail' : 'studio',
    area: v2Area,
    element: v2Element,
    ...(validTemplateId ? { template_id: validTemplateId } : {}),
    ...(optionValue ? { option_value: optionValue } : {}),
    ...(v2Position === undefined ? {} : { position: v2Position }),
  }, { studio: 'motion' });
}

/** Direct v2 interaction helper for Marketing Studio hero composer controls. */
export function reportAdsComposerV2Click(
  element: 'filter' | 'upload_asset' | 'dismiss',
  optionValue?: string,
): void {
  const option = toAdsV2Option(optionValue);
  trackV2ElementClicked(
    {
      page: 'studio',
      area: 'composer',
      element,
      ...(option ? { option_value: option } : {}),
    },
    { studio: 'motion' },
  );
}

/** Direct v2 interaction helper for Marketing Studio template recreate dialog controls. */
export function reportAdsRecreateV2Click(
  templateId: string,
  element: 'upload_asset' | 'dismiss' | 'toggle_instruction' | 'copy_brief' | 'open_template',
  optionValue?: string,
): void {
  const validTemplateId = sanitizeV2EntityId(templateId);
  const option = sanitizeSnakeEnum(optionValue);
  trackV2ElementClicked(
    {
      page: 'template_detail',
      area: 'template_detail',
      element,
      ...(validTemplateId ? { template_id: validTemplateId } : {}),
      ...(option ? { option_value: option } : {}),
    },
    { studio: 'motion' },
  );
}

/** Observed reference upload outcome in Ads Studio recreate modal or 3-step workbench. */
export function reportAdsReferenceUpload(requested: number, added: number): void {
  const safeRequested = Math.max(0, Math.floor(requested));
  const safeAdded = Math.max(0, Math.min(safeRequested, Math.floor(added)));
  const failed = Math.max(0, safeRequested - safeAdded);
  if (safeRequested === 0) return;
  send('studio_asset_import_result', {
    entry_point: 'template_reference',
    outcome: safeAdded === 0 ? 'failure' : failed > 0 ? 'partial' : 'success',
    requested_count: safeRequested,
    added_count: safeAdded,
    failed_count: failed,
  });
}
