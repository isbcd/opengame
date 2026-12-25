import type { GenerationJob, Modality } from '../../../shared/gateway';
import { isOpenDesignMonetizationProvider } from '../../../shared/monetization-gate';
import type { SuperAgentLiveMediaJob } from '../../../shared/super-agent';
import { FailureCardGateButton } from '../motion/monetization/FailureCardGateButton';
import './liveMediaFailureGate.css';

function resolveLiveMediaJobProvider(job: SuperAgentLiveMediaJob): string | undefined {
  const explicit = job.provider?.trim();
  if (explicit) return explicit;
  // Remote AMR-observed media tasks always run on OpenDesign-managed billing.
  if (job.remoteTaskId?.trim() && job.remoteEndpoint) return 'opendesign';
  const capability = job.capabilityId?.trim();
  if (capability) {
    const colon = capability.indexOf(':');
    if (colon > 0) return capability.slice(0, colon);
  }
  return undefined;
}

function liveMediaJobToFailureGateJob(job: SuperAgentLiveMediaJob): GenerationJob | null {
  if (job.state !== 'failed' || job.superseded) return null;
  const error = job.errorSummary?.trim();
  if (!error) return null;
  const provider = resolveLiveMediaJobProvider(job);
  if (!provider || !isOpenDesignMonetizationProvider(provider)) return null;
  const modality: GenerationJob['modality'] =
    job.modality === 'video' ? 'video' : job.modality === 'audio' ? 'audio' : 'image';
  return {
    id: job.id,
    state: 'failed',
    modality,
    error,
    prompt: '',
    parameters: {},
    requestHash: '',
    phase: 'failed',
    assets: [],
    createdAt: job.startedAt,
    updatedAt: job.updatedAt,
    model: {
      id: job.capabilityId ?? provider,
      provider,
      label: job.title,
      modality,
      modelId: job.capabilityId ?? provider,
      source: 'live',
      mode: modality === 'video' ? 'text-to-video' : modality === 'audio' ? 'text-to-audio' : 'text-to-image',
    },
  };
}

export function LiveMediaFailureGateButton({
  job,
  studioId,
  fallbackModality,
}: {
  job: SuperAgentLiveMediaJob;
  studioId?: string;
  fallbackModality: Modality;
}) {
  const failureJob = liveMediaJobToFailureGateJob(job);
  if (!failureJob) return null;
  return (
    <FailureCardGateButton
      job={failureJob}
      pageName="creative_studio"
      studioId={studioId}
      fallbackModality={fallbackModality}
      className="om-sa-live-failure-gate-btn"
    />
  );
}
