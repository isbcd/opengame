import type { GenerationJob, Modality } from '../../../shared/gateway';
import type { SuperAgentLiveMediaJob } from '../../../shared/super-agent';
import { FailureCardGateButton } from '../motion/monetization/FailureCardGateButton';
import './liveMediaFailureGate.css';

function liveMediaJobToFailureGateJob(job: SuperAgentLiveMediaJob): GenerationJob | null {
  if (job.state !== 'failed' || job.superseded) return null;
  const error = job.errorSummary?.trim();
  if (!error) return null;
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
      id: job.capabilityId ?? 'opendesign',
      provider: 'opendesign',
      label: job.title,
      modality,
      modelId: job.capabilityId ?? 'opendesign',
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
