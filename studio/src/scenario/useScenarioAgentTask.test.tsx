// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getSuperAgentChat } from '../super-agent/superAgentClient';
import { readAgentTask, useScenarioAgentTask } from './useScenarioAgentTask';

vi.mock('../super-agent/superAgentClient', () => ({ getSuperAgentChat: vi.fn() }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
let host: HTMLDivElement;
let snapshot: ReturnType<typeof useScenarioAgentTask>;
let runId: string | null;
const refresh = vi.fn(async () => {});
function Probe() {
  snapshot = useScenarioAgentTask(runId, refresh);
  return null;
}
async function render() { await act(async () => { root.render(<Probe />); }); }
function response(state: 'idle' | 'running' | 'waiting' | 'failed' | 'cancelled', id = 'chat-a') {
  return { conversation: { id, state } } as Awaited<ReturnType<typeof getSuperAgentChat>>;
}
beforeEach(() => {
  vi.useFakeTimers();
  vi.mocked(getSuperAgentChat).mockReset();
  refresh.mockClear();
  localStorage.clear();
  runId = 'run-a';
  localStorage.setItem('om-studio-agent-task:run-a', JSON.stringify({ chatId: 'chat-a', runId, state: 'running' }));
  host = document.createElement('div');
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  vi.useRealTimers();
  vi.restoreAllMocks();
  localStorage.clear();
});
describe('workflow task reconciliation', () => {
  it.each(['cancelled', 'failed', 'idle'] as const)('reconciles a restored running task to %s and refreshes saved outputs', async state => {
    vi.mocked(getSuperAgentChat).mockResolvedValue(response(state));
    await render();
    expect(getSuperAgentChat).toHaveBeenCalledWith('chat-a', { fresh: true });
    expect(snapshot.task?.state).toBe(state);
    expect(snapshot.working).toBe(false);
    expect(snapshot.sync).toBe('verified');
    expect(readAgentTask(runId)?.state).toBe(state);
    expect(refresh).toHaveBeenCalledOnce();
    await act(async () => { await vi.advanceTimersByTimeAsync(12000); });
    expect(getSuperAgentChat).toHaveBeenCalledOnce();
  });
  it('polls running and approval states until cancellation without overlapping requests', async () => {
    vi.mocked(getSuperAgentChat).mockResolvedValueOnce(response('running')).mockResolvedValueOnce(response('waiting')).mockResolvedValueOnce(response('cancelled'));
    await render();
    expect(snapshot.working).toBe(true);
    await act(async () => { await vi.advanceTimersByTimeAsync(4000); });
    expect(snapshot.task?.state).toBe('waiting');
    await act(async () => { await vi.advanceTimersByTimeAsync(4000); });
    expect(snapshot.working).toBe(false);
    expect(refresh).toHaveBeenCalledTimes(3);
  });
  it('does not present cached running state as live while checking or after a read error, and retries', async () => {
    vi.mocked(getSuperAgentChat).mockRejectedValueOnce(new Error('offline')).mockResolvedValue(response('cancelled'));
    await render();
    expect(snapshot.sync).toBe('error');
    expect(snapshot.working).toBe(false);
    expect(snapshot.pending).toBe(true);
    await act(async () => { snapshot.retry(); });
    expect(snapshot.task?.state).toBe('cancelled');
    expect(snapshot.pending).toBe(false);
  });
  it('keeps a workflow read failure visible even when the chat ended', async () => {
    vi.mocked(getSuperAgentChat).mockResolvedValue(response('idle'));
    refresh.mockRejectedValueOnce(new Error('workflow unavailable'));
    await render();
    expect(snapshot.sync).toBe('error');
    expect(snapshot.working).toBe(false);
  });
  it('ignores a late response after switching workflows', async () => {
    let complete!: (value: Awaited<ReturnType<typeof getSuperAgentChat>>) => void;
    vi.mocked(getSuperAgentChat).mockReturnValue(new Promise(resolve => { complete = resolve; }));
    await render();
    expect(snapshot.sync).toBe('checking');
    expect(snapshot.working).toBe(false);
    runId = 'run-b';
    await render();
    await act(async () => { complete(response('running')); });
    expect(snapshot.task).toBeNull();
    expect(refresh).not.toHaveBeenCalled();
  });
  it('rejects a mismatched persisted run association', () => {
    localStorage.setItem('om-studio-agent-task:run-a', JSON.stringify({ chatId: 'chat-b', runId: 'run-b', state: 'running' }));
    expect(readAgentTask('run-a')).toBeNull();
  });
  it('does not refresh or accept task state when the server binds the conversation to another run', async () => {
    vi.mocked(getSuperAgentChat).mockResolvedValue({ conversation: { id: 'chat-a', state: 'running', messages: [{ role: 'user', attachments: [{ kind: 'workflow', id: 'black-friday', title: 'Other workflow', runId: '11111111-1111-4111-8111-111111111111' }] }] } } as Awaited<ReturnType<typeof getSuperAgentChat>>);
    await render();
    expect(snapshot.sync).toBe('error');
    expect(snapshot.working).toBe(false);
    expect(refresh).not.toHaveBeenCalled();
  });
});
