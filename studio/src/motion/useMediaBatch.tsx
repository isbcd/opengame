import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { StudioToastViewport } from '../components/StudioToastViewport';
import { useI18n } from '../i18n/I18n';
import type { CloudAccountSummary } from './cloudAccountTypes';
import { mediaBatchClick, type PendingBatch } from './mediaBatch';

export type MediaBatch = ReturnType<typeof mediaBatchClick>;

export function useMediaBatch(account: CloudAccountSummary | null | undefined, inputs: unknown[]) {
  const { t } = useI18n();
  const pending = useRef<PendingBatch | null>(null);
  // Undo restores the pending work, never the permission to send it.
  const key = JSON.stringify(inputs);
  const revision = useMemo(() => ({ key }), [key]);
  const live = useRef(revision);
  useLayoutEffect(() => { live.current = revision; }, [revision]);
  const [shown, setShown] = useState<{ batch: PendingBatch; revision: object }>();
  const visible = shown?.revision === revision ? shown.batch : undefined;
  const notice = visible?.step.notice;
  const dismiss = () => setShown(undefined);
  const captureMedia = () => mediaBatchClick(pending, t, account, undefined, {
    visible, current: () => live.current === revision,
    show: batch => setShown(batch ? { batch, revision } : undefined),
  });
  const toast = notice && <StudioToastViewport dismissToast={dismiss}
    toasts={[{ id: 0, tone: 'error', presentation: 'feedback', message: notice, dismissible: true }]} />;
  return { captureMedia, notice, toast, dismiss };
}
