import type { PoolItem, ScenarioRun } from '../../../shared/scenario-runs';
import type { ScenarioBriefField, ScenarioDefinition, ScenarioId } from '../../../shared/scenarios';
import { parseQuickProductUrl } from './studioShowcaseData';

type TranslateFn = (key: string, params?: Record<string, string | number>) => string;

export function applyPendingQuickUrlPatch(params: {
  quickUrl: string;
  freshValues: Record<string, string>;
  scenarioId: ScenarioId;
  isZh: boolean;
  update: (patch: Record<string, string>) => void;
}): void {
  const rawQuickUrl = params.quickUrl.trim();
  if (!rawQuickUrl || rawQuickUrl === (params.freshValues.pageUrl ?? '').trim()) return;
  const parsedQuick = parseQuickProductUrl(rawQuickUrl, params.scenarioId, params.isZh);
  if (!parsedQuick) return;
  Object.assign(params.freshValues, parsedQuick.patch);
  params.update(parsedQuick.patch);
}

export function buildScenarioHandoffPromptAndTitle(params: {
  scenario: ScenarioDefinition;
  run: ScenarioRun | null;
  idea?: string;
  t: TranslateFn;
}): { prompt: string; title: string } {
  const { scenario, run, idea, t } = params;
  const visible = (idea ?? '').trim();
  const pageUrl = typeof run?.brief?.pageUrl === 'string' ? run.brief.pageUrl.trim() : '';
  const productName = typeof run?.brief?.productName === 'string' ? run.brief.productName.trim() : '';
  const brandName = typeof run?.brief?.brandName === 'string' ? run.brief.brandName.trim() : '';

  const detailLines = [
    pageUrl ? `${t('Destination URL')}: ${pageUrl}` : '',
    productName && !visible.includes(productName) ? `${t('Product name')}: ${productName}` : '',
    visible,
  ].filter(Boolean);

  const combined = detailLines.join('\n');
  const prompt = combined
    ? t('Make the full kit for this workflow: {idea}', { idea: combined })
    : t('Make the full kit for this workflow');

  let urlHost = '';
  if (pageUrl) {
    try {
      urlHost = new URL(pageUrl).hostname.replace(/^www\./i, '');
    } catch {
      // fail-open: fall back to other title candidates when URL cannot be parsed.
      urlHost = '';
    }
  }
  const title = (productName || brandName || urlHost || visible.split('\n')[0]?.trim() || t(scenario.title)).slice(0, 60);
  return { prompt, title };
}

export function hasScenarioLaunchInput(params: {
  values: Record<string, string>;
  inputFields: readonly ScenarioBriefField[];
  productImageCount: number;
  referenceCount: number;
  poolItems: readonly PoolItem[];
}): boolean {
  const { values, inputFields, productImageCount, referenceCount, poolItems } = params;
  if ((values.pageUrl ?? '').trim()) return true;
  if (
    productImageCount > 0
    || referenceCount > 0
    || poolItems.some(item => item.kind === 'image' && (item.source === 'upload' || item.tags.includes('product')))
  ) {
    return true;
  }
  return Boolean(
    (values.idea ?? '').trim()
    || (values.productName ?? '').trim()
    || (values.brandName ?? '').trim()
    || inputFields.some(field => Boolean((values[field.id] ?? '').trim())),
  );
}
