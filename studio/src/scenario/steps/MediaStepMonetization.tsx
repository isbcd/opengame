import type { GenerationJob, Modality, Model } from '../../../../shared/gateway';
import { isOpenDesignMonetizationProvider } from '../../../../shared/monetization-gate';
import type { StepIteration } from '../../../../shared/scenario-runs';
import type { ScenarioDefinition } from '../../../../shared/scenarios';
import { FailureCardGateButton } from '../../motion/monetization/FailureCardGateButton';
import { FirstExportUpsellBar } from '../../motion/monetization/FirstExportUpsellBar';
import { handleMonetizationGateError } from '../../motion/monetization/monetizationGateBus';
import { resolveMonetizationStudioId, type MonetizationStudioId } from '../../../../shared/monetization-studio';
import './mediaStepMonetization.css';

type ScenarioStudioHint = Pick<ScenarioDefinition, 'id' | 'category'> | null | undefined;

export function resolveScenarioMonetizationStudioId(scenario?: ScenarioStudioHint): MonetizationStudioId {
  return resolveMonetizationStudioId(null, {
    scenarioId: scenario?.id,
    scenarioCategory: scenario?.category,
    isAds: !scenario,
  });
}

function resolveScenarioJobProvider(
  job: { model?: string; provider?: string },
  availableModels?: readonly Model[],
): string | undefined {
  const explicit = job.provider?.trim();
  if (explicit) return explicit;
  const matched = availableModels?.find(model => model.id === job.model)?.provider?.trim();
  if (matched) return matched;
  const rawModel = job.model?.trim() ?? '';
  const colon = rawModel.indexOf(':');
  if (colon > 0) return rawModel.slice(0, colon);
  return undefined;
}

export function handleMediaStepGateError(
  error: unknown,
  modality: Modality,
  provider?: string,
  scenario?: ScenarioStudioHint,
): boolean {
  if (!isOpenDesignMonetizationProvider(provider)) return false;
  return Boolean(handleMonetizationGateError(error, {
    pageName: 'creative_studio',
    studioId: resolveScenarioMonetizationStudioId(scenario),
    modality,
    provider,
  }));
}

export function handleScenarioRetryGateError(
  error: unknown,
  job: { modality: Modality; model?: string; provider?: string },
  scenario?: ScenarioStudioHint,
): boolean {
  const provider = resolveScenarioJobProvider(job);
  return handleMediaStepGateError(error, job.modality, provider, scenario);
}

export function MediaStepFailureGateButton({
  iteration,
  availableModels,
  modelLabel,
  fallbackModality,
  scenario,
}: {
  iteration: StepIteration;
  availableModels: readonly Model[];
  modelLabel: string;
  fallbackModality: Modality;
  scenario?: ScenarioStudioHint;
}) {
  const job = iteration.job;
  if (!job || job.state !== 'failed') return null;
  const provider = resolveScenarioJobProvider(job, availableModels);
  if (!provider || !isOpenDesignMonetizationProvider(provider)) return null;
  const gateJob: GenerationJob = {
    id: job.jobId ?? iteration.id,
    state: 'failed',
    modality: job.modality,
    error: job.error,
    prompt: iteration.prompt ?? '',
    parameters: {},
    requestHash: '',
    phase: job.phase ?? 'failed',
    assets: [],
    createdAt: iteration.createdAt,
    updatedAt: iteration.createdAt,
    model: {
      id: job.model,
      provider,
      label: modelLabel,
      modality: job.modality,
      modelId: job.model,
      source: 'live',
      mode: job.modality === 'video' ? 'text-to-video' : job.modality === 'audio' ? 'text-to-audio' : 'text-to-image',
    },
  };
  return (
    <FailureCardGateButton
      job={gateJob}
      pageName="creative_studio"
      studioId={resolveScenarioMonetizationStudioId(scenario)}
      fallbackModality={fallbackModality}
      className="om-step-failure-gate-btn"
    />
  );
}

export function MediaStepExportUpsell({ scenario }: { scenario?: ScenarioStudioHint }) {
  return <FirstExportUpsellBar studioId={resolveScenarioMonetizationStudioId(scenario)} pageName="creative_studio" />;
}
