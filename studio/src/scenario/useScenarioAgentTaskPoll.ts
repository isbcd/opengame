import { useState } from 'react';
import { useVisibilityPolling } from '../hooks/useVisibilityPolling';

export type ScenarioAgentTaskState = 'running' | 'waiting' | 'idle' | 'failed' | 'cancelled';

export type ScenarioAgentTaskRef = {
  chatId: string;
  runId: string | null;
  state: ScenarioAgentTaskState;
};

const VALID_STATES = new Set<ScenarioAgentTaskState>(['running', 'waiting', 'idle', 'failed', 'cancelled']);
const TERMINAL_STATES = new Set<ScenarioAgentTaskState>(['idle', 'failed', 'cancelled']);

export function useScenarioAgentTaskPoll(params: {
  task: ScenarioAgentTaskRef | null;
  intervalMs: number;
  onPollAgentTask?: (chatId: string) => Promise<{ state: string } | null>;
  onTaskTransition: (next: ScenarioAgentTaskRef) => void;
  onRefresh: () => Promise<void>;
}): void {
  const { task, intervalMs, onPollAgentTask, onTaskTransition, onRefresh } = params;
  const [stoppedChatId, setStoppedChatId] = useState<string | null>(null);
  const working = Boolean(
    task
    && task.chatId
    && (task.state === 'running' || task.state === 'waiting')
    && stoppedChatId !== task.chatId,
  );

  useVisibilityPolling(
    async (signal) => {
      if (!task?.chatId || signal.aborted) return;
      const chatId = task.chatId;
      const boundRunId = task.runId;

      if (onPollAgentTask) {
        const result = await onPollAgentTask(chatId);
        if (signal.aborted) return;
        if (result === null) {
          // Chat was permanently deleted (404/410): stop polling and run one final refresh.
          setStoppedChatId(chatId);
          onTaskTransition({ chatId, runId: boundRunId, state: 'failed' });
          await onRefresh();
          return;
        }
        if (VALID_STATES.has(result.state as ScenarioAgentTaskState)) {
          const nextState = result.state as ScenarioAgentTaskState;
          if (TERMINAL_STATES.has(nextState)) setStoppedChatId(chatId);
          if (nextState !== task.state) {
            onTaskTransition({ chatId, runId: boundRunId, state: nextState });
          }
        }
      }

      if (!signal.aborted) {
        await onRefresh();
      }
    },
    {
      enabled: working,
      intervalMs,
      immediate: false,
      runWhenHidden: false,
      resetKey: task?.chatId,
    },
  );
}
