import { useRef, useState } from 'react';
import { manualSubmission, type ChatSubmission } from '../../../shared/chat-submission';
import type { SuperAgentActionCard } from '../../../shared/super-agent';
import { captureChatSubmission } from '../motion/chatOwner';
import { clearCardRetry, hasCardRetry } from '../utils/chatConflict';
import type { AccountHandoffResume } from './useAccountHandoff';

const recovered = new Set<string>();
export function resetGateActionRecovered() { recovered.clear(); }

export function useGateContinuation(card: SuperAgentActionCard, key: string, resume?: AccountHandoffResume) {
  const [, update] = useState(0);
  const attempt = useRef<{ key: string; submission?: ChatSubmission; failed?: boolean; pending?: Promise<void> }>(undefined);
  const current = attempt.current?.key === key ? attempt.current : undefined;
  const retryable = current?.failed || hasCardRetry(key);

  // A gate can report recovery repeatedly (focus, polling or a modal). Only the
  // explicit retry controls may adopt the account offered by a conflict.
  function begin() {
    if (attempt.current?.key === key && (attempt.current.pending || attempt.current.failed)) return;
    if (resume) attempt.current = { key, submission: captureChatSubmission() };
  }
  async function run(manual = false) {
    if (!resume || recovered.has(key)) return;
    const action = attempt.current;
    if (!action || action.key !== key) return;
    if (action.pending) return action.pending;
    if (action.failed && !manual) throw new Error();
    if (manual) action.submission = action.submission?.retry ? manualSubmission(action.submission) : captureChatSubmission();
    const { submission } = action;
    action.pending = Promise.resolve().then(() => resume(card, { key, ...(submission && { submission }) })).then(() => {
      recovered.add(key);
      clearCardRetry(key);
      update(n => n + 1);
    }).catch(error => {
      if ((error as { status?: number })?.status === 409) {
        action.failed = true;
        update(n => n + 1);
      }
      throw error;
    }).finally(() => { action.pending = undefined; });
    return action.pending;
  }
  const retry = resume && retryable ? () => {
    if (attempt.current?.key !== key) begin();
    void run(true).catch(() => { /* fail-open: The workspace already reported the failure. */ });
  } : undefined;
  return {
    recovered: recovered.has(key), begin, retry,
    onRecovered: resume ? (source?: 'retry') => run(source === 'retry') : undefined,
  };
}
