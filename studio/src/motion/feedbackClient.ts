import { trackEvent } from '../telemetry/client';
import type { FeedbackSourceId } from './feedbackCopy';

export interface FeedbackDraft {
  message: string;
  source: FeedbackSourceId | null;
  sourceDetail: string | null;
  contact: string | null;
}

export type FeedbackSubmissionPayload = FeedbackDraft & {
  requestId: string;
  context: ReturnType<typeof createFeedbackContext>;
};

export function createFeedbackContext(locale: string) {
  const path = window.location.pathname;
  return {
    clientType: 'local' as const,
    locale,
    regionProfile: locale === 'zh-CN' ? 'cn' : 'global',
    pagePath: path.startsWith('//') || path.length > 2048 ? '/' : path,
  };
}

export function reportFeedback(action: 'open' | 'success' | 'error', trigger: 'pill' | 'icon') {
  try {
    trackEvent('studio_user_feedback', { action, trigger });
  } catch {
    // Submission remains available even if tracking is unavailable.
  }
}

export async function submitFeedback(payload: FeedbackSubmissionPayload, verify: boolean, signal: AbortSignal) {
  const response = await fetch('/motion-api/user-feedback', {
    method: 'POST',
    credentials: 'same-origin',
    referrerPolicy: 'origin',
    redirect: 'error',
    headers: { 'Content-Type': 'application/json', ...(verify ? { 'X-Feedback-Verify': '1' } : {}) },
    body: JSON.stringify(payload),
    signal: AbortSignal.any([signal, AbortSignal.timeout(verify ? 140_000 : 18_000)]),
  });
  if (response.status === 428 || response.status === 401) return 'verify';
  if (!response.ok) throw new Error('Feedback submission failed');
  const receipt = await response.json();
  if (typeof receipt?.feedbackId !== 'string' || !receipt.feedbackId.trim()) {
    throw new Error('Missing feedback receipt');
  }
  return 'submitted';
}
