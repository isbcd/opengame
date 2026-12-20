import type { ScenarioBriefField, ScenarioDefinition, ScenarioStepDefinition } from '../../../shared/scenarios';
import type { PoolItem, ScenarioBundleReceipt, ScenarioRun, ScenarioStepState } from '../../../shared/scenario-runs';
import { curatedAdArtwork } from './curatedAdTemplates';
import type { AgentTask } from './useScenarioAgentTask';

export type ScenarioStudioExportState = {
  status: 'idle' | 'packing' | 'downloading' | 'ready' | 'expired' | 'error';
  runId: string | null;
  bundle: ScenarioBundleReceipt | null;
  signedDownloadUrl: string | null;
  expiresAt: number | null;
  error: string | null;
};

export function stepOutputs(
  step: ScenarioStepDefinition,
  state: ScenarioStepState | undefined,
  run: ScenarioRun | null,
  poolById: Map<string, PoolItem>,
) {
  const seen = new Set<string>();
  const items: PoolItem[] = [];
  const add = (item: PoolItem | undefined) => { if (item && !seen.has(item.id)) { seen.add(item.id); items.push(item); } };
  for (const iteration of [...(state?.iterations ?? [])].reverse()) {
    for (const output of iteration.outputs) if (output.type === 'pool') add(poolById.get(output.poolItemId));
  }
  for (const item of run?.pool ?? []) if (item.stepId === step.id) add(item);
  const iteration = latestIteration(state);
  const posts = iteration?.outputs.flatMap(output => output.type === 'social' ? output.posts : []) ?? [];
  const scripts = iteration?.outputs.flatMap(output => output.type === 'script' ? [output.text] : []) ?? [];
  const domestic = new Set(['xiaohongshu', 'douyin', 'weibo', 'bilibili', 'wechat']);
  const ordered = posts.map((post, index) => ({ post, index }))
    .sort((a, b) => Number(domestic.has(a.post.platform)) - Number(domestic.has(b.post.platform)) || a.index - b.index)
    .map(entry => entry.post);
  const shown = ordered.length ? items.filter(item => item.kind !== 'text') : items;
  return { items: shown, posts: ordered, scripts: ordered.length ? [] : scripts };
}

export const AUTOSAVE_DELAY_MS = 800;

export const STYLE_VISUAL_META: Record<string, { thumb: string }> = {
  'bf-bold': { thumb: curatedAdArtwork.kineticSneakerImg },
  'bf-luxury': { thumb: curatedAdArtwork.ambrePerfumeImg },
  'bf-studio': { thumb: curatedAdArtwork.northlineBagImg },
  'bf-lifestyle': { thumb: curatedAdArtwork.kazeTeaImg },
  'inf-hook': { thumb: curatedAdArtwork.solaUgcImg },
  'inf-unbox': { thumb: curatedAdArtwork.miaPodcastImg },
  'inf-expert': { thumb: curatedAdArtwork.lumenAudioImg },
  'inf-live': { thumb: curatedAdArtwork.yuzuPopImg },
  'launch-editorial': { thumb: curatedAdArtwork.atelierGiftImg },
  'launch-tech': { thumb: curatedAdArtwork.lumenAudioImg },
  'launch-vibrant': { thumb: curatedAdArtwork.fizzySkyImg },
  'launch-warm': { thumb: curatedAdArtwork.kazeTeaImg },
  'film-cinema': { thumb: curatedAdArtwork.ambrePerfumeImg },
  'film-kinetic': { thumb: curatedAdArtwork.kineticSneakerImg },
  'film-product': { thumb: curatedAdArtwork.lumenAudioImg },
  'film-playful': { thumb: curatedAdArtwork.yuzuPopImg },
  'code-neon': { thumb: curatedAdArtwork.kineticSneakerImg },
  'code-data': { thumb: curatedAdArtwork.lumenAudioImg },
  'code-typo': { thumb: curatedAdArtwork.atelierGiftImg },
  'code-shader': { thumb: curatedAdArtwork.fizzySkyImg },
};

export const hiddenStudioPresets = new Set(['bf-keyboard', 'design-saas', 'motion-reel', 'gemini-3d', 'inf-review']);
export const HANDOFF_POLL_MS = 8000;
export const HANDOFF_POLL_LIMIT_MS = 15 * 60 * 1000;

export type DeliverableState = 'waiting' | 'making' | 'ready' | 'failed' | 'cancelled' | 'skipped';

export function formatZipBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 1024) return `${Math.max(0, Math.round(bytes || 0))} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function briefText(brief: Record<string, string | string[]> | undefined, id: string): string {
  const value = brief?.[id];
  return typeof value === 'string' ? value : '';
}

export function studioInputFields(scenario: ScenarioDefinition): ScenarioBriefField[] {
  return scenario.briefFields.filter(field => field.id !== 'idea' && field.required);
}

function latestIteration(state: ScenarioStepState | undefined) {
  if (!state?.iterations.length) return undefined;
  return state.iterations.find(iteration => iteration.id === state.activeIterationId) ?? state.iterations[state.iterations.length - 1];
}

export function deliverableState(state: ScenarioStepState | undefined): DeliverableState {
  if (state?.status === 'skipped') return 'skipped';
  const iteration = latestIteration(state);
  if (iteration?.job && (iteration.job.state === 'queued' || iteration.job.state === 'running' || iteration.job.state === 'cancelling')) return 'making';
  if (iteration?.job?.state === 'failed') return 'failed';
  if (iteration?.job?.state === 'cancelled') return 'cancelled';
  const hasOutput = iteration?.outputs.some(output => output.type === 'pool' ? Boolean(output.poolItemId)
    : output.type === 'script' ? Boolean(output.text.trim()) : output.type === 'social' && output.posts.some(post => post.text.trim()));
  if (hasOutput || state?.links.designProjectId || state?.links.motionProjectId) return 'ready';
  if (state?.status === 'in-progress') return 'making';
  return 'waiting';
}

export const agentTaskMessages: Record<AgentTask['state'], string> = {
  running: 'Super Agent task is running. Outputs appear only after they are saved to this workflow.',
  waiting: 'Super Agent is waiting for you to approve a step.',
  idle: 'Super Agent conversation ended. Only outputs saved to this workflow count as delivered; check the results below.',
  failed: 'Super Agent task failed. Open the task to review the error and any saved results.',
  cancelled: 'Super Agent task was cancelled. Previously saved outputs are retained.',
};

export const restoredStatus = (state: ScenarioStepState | undefined): ScenarioStepState['status'] =>
  latestIteration(state)?.outputs.length ? 'done' : 'todo';

export function resolveSocialDimension(platform: string, aspect?: string): string {
  const raw = aspect?.trim();
  if (raw === '9:16') return '9:16 · 1080×1920';
  if (raw === '4:5') return '4:5 · 1080×1350';
  if (raw === '3:4') return '3:4 · 1080×1440';
  if (raw === '16:9') return '16:9 · 1920×1080';
  if (raw === '1:1') return '1:1 · 1080×1080';
  const p = platform.toLowerCase();
  if (p.includes('tiktok') || p.includes('douyin') || p.includes('youtube')) return '9:16 · 1080×1920';
  if (p.includes('red') || p.includes('xiaohongshu')) return '3:4 · 1080×1440';
  if (p === 'x' || p.includes('twitter')) return '16:9 · 1600×900';
  return '4:5 · 1080×1350';
}

type TranslateFn = (key: string) => string;

export function resolveSocialSceneLabel(platform: string, t: TranslateFn, aspect?: string): string {
  const p = platform.toLowerCase();
  if (p.includes('insta')) {
    if (aspect === '9:16') return t('Social · Reels');
    return t('Social · Feed post');
  }
  if (p.includes('tiktok') || p.includes('douyin')) return t('Social · Short video');
  if (p === 'x' || p.includes('twitter')) return t('Social · X post');
  if (p.includes('youtube')) return t('Social · Shorts');
  if (p.includes('red') || p.includes('xiaohongshu')) return t('Social · Note');
  return t('Social post');
}

function resolveAssetSceneLabel(item: PoolItem, step: ScenarioStepDefinition, t: TranslateFn): string {
  if (item.kind === 'audio') return t('Video audio');
  if (item.kind === 'text') {
    return step.id === 'social' ? t('Social copy') : t('Video script');
  }
  const haystack = `${item.label ?? ''} ${(item.tags ?? []).join(' ')}`.toLowerCase();
  if (/flatlay|flat-lay/.test(haystack)) return t('Product · Flatlay');
  if (/usage|apply|demo|routine|tutorial/.test(haystack)) return t('Product · Usage');
  if (/detail|close-?up|macro|texture/.test(haystack)) return t('Product · Detail');
  if (/studio|white|pack|duo|set/.test(haystack)) return t('Product · Studio');
  if (/lifestyle|mood|scene|ambient|sunlight|water/.test(haystack)) return t('Product · Lifestyle');
  return t('Product visual');
}

export function resolveAssetChannelSpec(item: PoolItem, step: ScenarioStepDefinition, t: TranslateFn): { channel: string; size: string } {
  const haystack = `${item.label ?? ''} ${(item.tags ?? []).join(' ')}`.toLowerCase();
  if (item.kind === 'video' || item.ref.type === 'motion') {
    const isWide = /16[:x]9|landscape|youtube|banner/.test(haystack);
    return {
      channel: isWide ? t('Storefront / YouTube') : t('TikTok / IG Reels'),
      size: isWide ? '16:9 · 1920×1080' : '9:16 · 1080×1920',
    };
  }
  if (item.kind === 'page' || item.ref.type === 'design') {
    return {
      channel: t('Shopify / Landing Page'),
      size: t('16:10 · 1440px Responsive'),
    };
  }
  if (/16[:x]9|banner|hero/.test(haystack)) {
    return { channel: t('Storefront Banner'), size: '16:9 · 1920×1080' };
  }
  if (/detail|close-?up|macro|texture/.test(haystack)) {
    return { channel: t('PDP Detail Shot'), size: '4:5 · 1080×1350' };
  }
  if (/lifestyle|mood|scene|ambient/.test(haystack)) {
    return { channel: t('IG / Social Lifestyle'), size: '4:5 · 1080×1350' };
  }
  if (/studio|white|pack|duo|set/.test(haystack) || step.id === 'product-images') {
    return { channel: t('Amazon / Shopify Hero'), size: '1:1 · 2048×2048' };
  }
  return {
    channel: resolveAssetSceneLabel(item, step, t),
    size: '4:5 · 1080×1350',
  };
}
