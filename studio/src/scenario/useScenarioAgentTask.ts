import { useEffect, useRef, useState } from 'react';
import { getPrivateStorageEpoch, isCurrentPrivateStorageEpoch, subscribePrivateStorageInvalidation } from '../motion/swrCache';
import { safeLocalStorage } from '../utils/safeStorage';
import { readScenarioAgentChat } from './scenarioClient';

export type AgentTask = { chatId: string; runId: string | null; state: 'idle' | 'running' | 'waiting' | 'failed' | 'cancelled' };
const KEY = 'om-studio-agent-task:';
const STATES = ['idle', 'running', 'waiting', 'failed', 'cancelled'];

export function readAgentTask(runId: string | null | undefined): AgentTask | null {
  if (!runId) return null;
  const storage = safeLocalStorage();
  if (!storage) return null;
  try {
    const raw = storage.getItem(KEY + runId);
    if (!raw) return null;
    const value = JSON.parse(raw);
    if (value && typeof value.chatId === 'string' && value.chatId.trim() && STATES.includes(value.state)
      && (!value.runId || value.runId === runId)) {
      return { chatId: value.chatId, runId, state: value.state };
    }
    storage.removeItem(KEY + runId);
  } catch {
    // fail-open: Treat invalid or unavailable storage as no association.
  }
  return null;
}

function writeAgentTask(task: AgentTask): void {
  if (!task.runId) return;
  try {
    safeLocalStorage()?.setItem(KEY + task.runId, JSON.stringify(task));
  } catch {
    // fail-open: Persisting the task locator is optional when storage is full or restricted.
  }
}

/** Cached task state is a locator, never evidence that generation is still running. */
export function useScenarioAgentTask(runId: string | null, refresh: (options?: { throwOnError?: boolean }) => Promise<void>) {
  const [task, setTask] = useState<AgentTask | null>(() => readAgentTask(runId));
  const [sync, setSync] = useState<'checking' | 'verified' | 'error'>('checking');
  const [attempt, setAttempt] = useState(0);
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;
  const current = task?.runId === runId ? task : null;
  const chatId = current?.chatId;

  useEffect(() => {
    setTask(readAgentTask(runId));
    setSync('checking');
  }, [runId]);

  useEffect(() => subscribePrivateStorageInvalidation(() => {
    setTask(null);
    setSync('checking');
  }), []);

  useEffect(() => {
    if (!runId || !chatId) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const epoch = getPrivateStorageEpoch();
    const active = () => !cancelled && isCurrentPrivateStorageEpoch(epoch);
    const poll = async () => {
      let terminal = false;
      try {
        const { conversation } = await readScenarioAgentChat(chatId);
        if (!active()) return;
        if (conversation.id !== chatId || !STATES.includes(conversation.state)) throw new Error('Invalid task snapshot');
        const messages = conversation.messages ?? [];
        const hasBoundWorkflow = messages.some(message => message.attachments?.some(item => item.kind === 'workflow' && item.runId));
        if (hasBoundWorkflow && !messages.some(message => message.attachments?.some(item => item.kind === 'workflow' && item.runId === runId))) {
          throw new Error('Workflow task association mismatch');
        }
        const next = { chatId, runId, state: conversation.state };
        writeAgentTask(next);
        setTask(next);
        terminal = next.state !== 'running' && next.state !== 'waiting';
        // A finished conversation is not a finished kit: only workflow outputs establish delivery.
        await refreshRef.current({ throwOnError: true });
        if (!active()) return;
        setSync('verified');
      } catch {
        if (!active()) return;
        setSync('error');
        terminal = false;
      }
      if (active() && !terminal) timer = setTimeout(() => void poll(), 4000);
    };
    setSync('checking');
    void poll();
    return () => { cancelled = true; clearTimeout(timer); };
  }, [runId, chatId, attempt]);

  return {
    task: current,
    sync,
    working: sync === 'verified' && (current?.state === 'running' || current?.state === 'waiting'),
    pending: Boolean(current && sync !== 'verified'),
    retry: () => setAttempt(value => value + 1),
    start: (next: AgentTask) => { writeAgentTask(next); setSync('checking'); setTask(next); },
  };
}
