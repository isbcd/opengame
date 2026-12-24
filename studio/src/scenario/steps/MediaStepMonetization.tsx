import type { GenerationJob, Modality, Model } from '../../../../shared/gateway';
import type { StepIteration } from '../../../../shared/scenario-runs';
import { FailureCardGateButton } from '../../motion/monetization/FailureCardGateButton';
import { FirstExportUpsellBar } from '../../motion/monetization/FirstExportUpsellBar';
import { handleMonetizationGateError } from '../../motion/monetization/monetizationGateBus';
import './mediaStepMonetization.css';

export function handleMediaStepGateError(error: unknown, modality: Modality, provider?: string): boolean {
  return Boolean(handleMonetizationGateError(error, {
    pageName: 'creative_studio',
    studioId: 'ads',
    modality,
    provider,
  }));
}

export function MediaStepFailureGateButton({
  iteration,
  availableModels,
  modelLabel,
  fallbackModality,
}: {
  iteration: StepIteration;
  availableModels: readonly Model[];
  modelLabel: string;
  fallbackModality: Modality;
}) {
  const job = iteration.job;
  if (!job || job.state !== 'failed') return null;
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
      provider: availableModels.find(m => m.id === job.model)?.provider ?? 'opendesign',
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
      studioId="ads"
      fallbackModality={fallbackModality}
      className="om-step-failure-gate-btn"
    />
  );
}

export function MediaStepExportUpsell() {
  return <FirstExportUpsellBar studioId="motion" pageName="creative_studio" />;
}
