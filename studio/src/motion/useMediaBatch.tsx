import { useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent, type PointerEvent } from 'react';
import { StudioToastViewport } from '../components/StudioToastViewport';
import { useI18n } from '../i18n/I18n';
import type { CloudAccountSummary } from './cloudAccountTypes';
import { mediaBatchClick, type PendingBatch } from './mediaBatch';

export type MediaBatch = ReturnType<typeof mediaBatchClick>;

export type MediaTrigger = MouseEvent<HTMLButtonElement> | KeyboardEvent;
const CONFIRMATION_DELAY_MS = 500;

export function useConfirmationPress(visible?: object) {
  const readyAt = useRef(Infinity);
  type Press = HTMLButtonElement | 'blocked' | null;
  const pointer = useRef<Press>(null);
  const keyboard = useRef<Press>(null);
  useLayoutEffect(() => {
    if (!visible) return;
    // The first callback precedes paint. Count the guard interval from the next frame.
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => { readyAt.current = performance.now() + CONFIRMATION_DELAY_MS; });
    });
    return () => {
      cancelAnimationFrame(frame);
      readyAt.current = Infinity;
      // A release from a previous step must not become a standalone activation.
      if (pointer.current) pointer.current = 'blocked';
      if (keyboard.current) keyboard.current = 'blocked';
    };
  }, [visible]);

  function ready(event: MediaTrigger) {
    // A busy main thread can deliver a press that began before the deadline.
    return performance.now() >= readyAt.current && event.timeStamp >= readyAt.current;
  }
  function begin(event: PointerEvent<HTMLButtonElement> | KeyboardEvent<HTMLButtonElement>) {
    if ('key' in event && event.key !== 'Enter' && event.key !== ' ') return;
    const pressed = 'key' in event ? keyboard : pointer;
    pressed.current = ready(event) && !('repeat' in event && event.repeat) ? event.currentTarget : 'blocked';
  }
  function confirm(event?: MediaTrigger) {
    if (!event) return false;
    if ('repeat' in event) return !event.repeat && ready(event);
    // Keyboard and assistive clicks have no click count. A pointer can still be held.
    const pressed = event.detail === 0 ? keyboard : pointer;
    const button = pressed.current;
    pressed.current = null;
    return ready(event) && event.detail <= 1 && (button === null || button === event.currentTarget);
  }
  const press = {
    onPointerDown: begin, onKeyDown: begin,
    onPointerCancel: () => { pointer.current = null; },
    onBlur: () => { keyboard.current = null; },
  };
  return { press, confirm };
}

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
  const { press, confirm } = useConfirmationPress(visible);
  const captureMedia = (event?: MediaTrigger) => mediaBatchClick(pending, t, account, undefined, {
    visible, confirmed: confirm(event), current: () => live.current === revision,
    show: batch => setShown(batch ? { batch, revision } : undefined),
  });
  const toast = notice && <StudioToastViewport dismissToast={dismiss}
    toasts={[{ id: 0, tone: 'error', presentation: 'feedback', message: notice, dismissible: true }]} />;
  return { captureMedia, press, notice, toast, dismiss };
}
