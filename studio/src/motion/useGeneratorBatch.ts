import { useMemo, useRef, useState } from 'react';
import { submissionConflict } from '../../../shared/chat-submission';
import { useI18n } from '../i18n/I18n';
import type { CloudApiError, GenerateInput, GenerationAttempt, GenerationJob } from './gatewayClient';
import { nextMediaStep, type MediaStep } from './mediaBatchPlan';
import { useConfirmationPress, type MediaTrigger } from './useMediaBatch';
import { AcceptedChatOutsideScope, useMediaSubmission, type MediaSubmission } from './useMediaSubmission';

type Batch = { key: string; id: string; step: MediaStep<GenerationAttempt>; media: MediaSubmission };

export function useGeneratorBatch(requestId: string, count: number, inputs: unknown[]) {
  const { t } = useI18n();
  const capture = useMediaSubmission();
  const key = JSON.stringify([requestId, count, ...inputs]);
  const revision = useMemo(() => ({ key }), [key]);
  const pending = useRef<Batch | null>(null);
  const [shown, setShown] = useState<{ revision: object; batch: Batch }>();
  const visible = shown?.revision === revision ? shown.batch : undefined;
  const { press, confirm } = useConfirmationPress(visible);

  function start(event?: MediaTrigger, retry?: MediaSubmission) {
    const previous = pending.current?.key === key ? pending.current : null;
    const confirmed = confirm(event);
    if (retry && (previous?.media !== retry || previous.step.check.length || !retry.current())) return;
    if (previous?.step.notice && (visible !== previous || !confirmed)) {
      if (visible !== previous) setShown({ revision, batch: previous });
      return;
    }
    setShown(undefined);
    const id = previous?.id ?? `${requestId}-${crypto.randomUUID()}`;
    const owner = previous?.step.owner;
    const media = retry ?? capture(id, owner && { binding: { owner } });
    const step = previous?.step ?? nextMediaStep<GenerationAttempt>({ owner: media.submission?.binding.owner, fresh: count, unknown: [] }, t)!;

    async function run(input: GenerateInput, publish: (job: GenerationJob) => void) {
      // A serial batch stops at the first failure, so only its first remaining item can be uncertain.
      const attempts = [...step.check.map(item => item.request), ...Array.from({ length: step.send }, (): GenerationAttempt => ({}))];
      let remaining = attempts.length;
      for (const attempt of attempts) {
        const requestId = `${id}-${count - remaining}`;
        const payload = { ...input, requestId, idempotencyKey: requestId };
        try {
          media.assertCurrent();
          const { job } = await media.model(payload, attempt);
          if (!media.current()) throw new AcceptedChatOutsideScope();
          remaining--;
          publish(job);
        } catch (error) {
          const failure = error as CloudApiError;
          const owner = step.owner ?? media.submission?.binding.owner;
          const accepted = error instanceof AcceptedChatOutsideScope;
          if (accepted) remaining--;
          const conflict = submissionConflict(failure.status ?? 0, failure);
          const uncertain = !accepted && attempt.prepared && !media.submission?.unconfirmed
            && (step.check[0]?.request === attempt || (!conflict && failure.applied !== false));
          const unknown = uncertain ? [{ request: attempt, owner }] : [];
          const next = nextMediaStep({ owner, fresh: remaining - unknown.length, unknown }, t, failure);
          pending.current = next && { key, id, step: next, media };
          if (pending.current?.step.notice && !accepted) {
            setShown({ revision, batch: pending.current });
            if (conflict || uncertain) return;
          }
          throw error;
        }
      }
      pending.current = null;
    }
    return { media, run };
  }
  return { press, start, notice: visible?.step.notice };
}
