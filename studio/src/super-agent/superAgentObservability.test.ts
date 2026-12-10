// OPEND-6849: Super Agent failures reach Sentry with IDs and closed codes only, and a running turn that streams no
// change for a minute is reported once as stalled.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  initBrowserObservability,
  resetBrowserObservabilityForTests,
  type SentryBrowserSdkLike,
} from '@openmotion/observability/browser';
import type { SuperAgentChat } from '../../../shared/super-agent';
import {
  describeSuperAgentError,
  latestSuperAgentTurnId,
  rememberSuperAgentTurn,
  reportSuperAgentFailure,
  resetSuperAgentObservabilityForTests,
  SUPER_AGENT_STALL_THRESHOLD_MS,
  SuperAgentTurnWatch,
} from './superAgentObservability';

/** Text a user typed and a credential; neither may reach a report. */
const PROMPT = 'Build my secret tower defense game for Alice';
const FAKE_TOKEN = 'sk-live-0123456789abcdefFAKE';
const BEARER = `Bearer ${FAKE_TOKEN}`;

function recordingSdk() {
  const sdk = {
    init: vi.fn(),
    browserTracingIntegration: vi.fn(() => ({ name: 'BrowserTracing' })),
    captureException: vi.fn(() => 'evt'),
    captureReactException: vi.fn(() => 'react-evt'),
    reactErrorHandler: vi.fn(() => vi.fn()),
    setUser: vi.fn(),
    setTag: vi.fn(),
    setContext: vi.fn(),
    addBreadcrumb: vi.fn(),
    flush: vi.fn(async () => true),
    metrics: { count: vi.fn(), gauge: vi.fn(), distribution: vi.fn() },
  } as unknown as SentryBrowserSdkLike;
  initBrowserObservability({ sdk, config: { dsn: 'https://key@sentry.example.invalid/1', environment: 'test', tracesSampleRate: 0 } });
  return sdk;
}

type Captured = [Error, { tags: Record<string, string>; extra?: Record<string, unknown>; level?: string; fingerprint?: string[] }];

function captured(sdk: SentryBrowserSdkLike): Captured[] {
  return vi.mocked(sdk.captureException).mock.calls as unknown as Captured[];
}

function expectNoSecrets(value: unknown) {
  const serialized = JSON.stringify(value, (_key, item) => (item instanceof Error ? { name: item.name, message: item.message, stack: item.stack } : item));
  expect(serialized).not.toContain(PROMPT);
  expect(serialized).not.toContain('secret tower');
  expect(serialized).not.toContain(FAKE_TOKEN);
  expect(serialized).not.toContain('Bearer');
  expect(serialized).not.toMatch(/cookie/i);
}

function chat(overrides: Partial<SuperAgentChat> = {}): SuperAgentChat {
  return {
    id: 'chat-1',
    title: 'Tower defense',
    engine: 'pilot',
    permissionMode: 'auto',
    createdAt: 1,
    updatedAt: 10,
    state: 'running',
    threadId: 'pilot-session-1',
    artifacts: [],
    approvals: [],
    messages: [
      { id: 'u1', role: 'user', text: PROMPT, createdAt: 1, trackingTurnId: 'turn-1' },
      { id: 'a1', role: 'assistant', text: 'Working', createdAt: 2, status: 'streaming' },
    ],
    ...overrides,
  } as SuperAgentChat;
}

function progressed(base: SuperAgentChat, updatedAt: number, reply: string): SuperAgentChat {
  return {
    ...base,
    updatedAt,
    messages: [base.messages[0]!, { id: 'a1', role: 'assistant', text: reply, createdAt: 2, status: 'streaming' }],
  };
}

beforeEach(() => {
  resetBrowserObservabilityForTests();
  resetSuperAgentObservabilityForTests();
});

afterEach(() => {
  vi.useRealTimers();
  resetBrowserObservabilityForTests();
  resetSuperAgentObservabilityForTests();
});

describe('reportSuperAgentFailure', () => {
  it('sends a synthetic error with conversation, turn and closed codes, never the original message', () => {
    const sdk = recordingSdk();
    // A server error that echoes the prompt and a token, as a misbehaving upstream could.
    const thrown = Object.assign(new Error(`Upstream rejected "${PROMPT}" with ${BEARER}`), { status: 502, code: 'PILOT_UNAVAILABLE' });
    reportSuperAgentFailure('send_failed', {
      conversationId: 'chat-1',
      turnId: 'req-1',
      requestId: 'req-1',
      stage: 'turn',
      engine: 'pilot',
      ...describeSuperAgentError(thrown),
    });
    expect(sdk.captureException).toHaveBeenCalledTimes(1);
    const [error, context] = captured(sdk)[0]!;
    expect(error.message).toBe('Super Agent send failed');
    expect(error.name).toBe('SuperAgentFailure');
    expect(context.tags).toEqual({
      area: 'super_agent',
      super_agent_failure: 'send_failed',
      super_agent_error_code: 'PILOT_UNAVAILABLE',
      super_agent_stage: 'turn',
      super_agent_engine: 'pilot',
      http_status: '502',
      conversation_id: 'chat-1',
      turn_id: 'req-1',
    });
    expect(context.extra).toEqual({ request_id: 'req-1', error_name: 'Error' });
    expect(context.fingerprint).toEqual(['super-agent', 'send_failed', 'PILOT_UNAVAILABLE']);
    expect(context.level).toBe('error');
    expectNoSecrets(captured(sdk));
  });

  it('drops free text placed in identifier and code fields', () => {
    const sdk = recordingSdk();
    reportSuperAgentFailure('preview_load_failed', {
      conversationId: PROMPT,
      turnId: BEARER,
      projectId: `p ${FAKE_TOKEN}`,
      errorCode: `${PROMPT} ${FAKE_TOKEN}`,
      stage: 'game startup',
      errorName: BEARER,
      waitedSeconds: Number.NaN,
    });
    const [, context] = captured(sdk)[0]!;
    expect(context.tags.super_agent_error_code).toBe('invalid');
    expect(context.tags.super_agent_stage).toBe('invalid');
    expect(context.tags.conversation_id).toBeUndefined();
    expect(context.tags.turn_id).toBeUndefined();
    expect(context.extra).toEqual({ error_name: 'invalid' });
    expectNoSecrets(captured(sdk));
  });

  it('derives closed error codes from status, network failures and names', () => {
    expect(describeSuperAgentError(Object.assign(new Error(PROMPT), { status: 429 }))).toEqual({
      errorCode: 'http_429', httpStatus: 429, errorName: 'Error',
    });
    expect(describeSuperAgentError(new TypeError('Failed to fetch'))).toEqual({ errorCode: 'network_error', errorName: 'TypeError' });
    expect(describeSuperAgentError(Object.assign(new Error('x'), { code: PROMPT }))).toEqual({ errorCode: 'unknown', errorName: 'Error' });
    expect(describeSuperAgentError('plain string')).toEqual({ errorCode: 'unknown' });
  });

  it('names the latest watched turn when a failure is reported without one', () => {
    const sdk = recordingSdk();
    rememberSuperAgentTurn('chat-1', 'turn-7');
    reportSuperAgentFailure('preview_load_failed', { conversationId: 'chat-1', errorCode: 'startup_timeout' });
    expect(captured(sdk)[0]![1].tags.turn_id).toBe('turn-7');
  });

  it('is a no-op when browser observability is off', () => {
    expect(reportSuperAgentFailure('turn_failed', { conversationId: 'chat-1' })).toBeUndefined();
  });

  it('finds the latest user turn, preferring the tracking turn ID', () => {
    expect(latestSuperAgentTurnId(chat())).toBe('turn-1');
    expect(latestSuperAgentTurnId(chat({ messages: [{ id: 'u9', role: 'user', text: 'x', createdAt: 1 }] }))).toBe('u9');
    expect(latestSuperAgentTurnId(null)).toBeNull();
  });
});

describe('SuperAgentTurnWatch', () => {
  it('reports a turn that fails while watched once, with its error code and no message text', () => {
    const sdk = recordingSdk();
    const watch = new SuperAgentTurnWatch();
    watch.observe(chat());
    watch.noteStreamError('chat-1');
    const failed = chat({ state: 'failed', updatedAt: 20, errorCode: 'MODEL_STREAM_CLOSED' as SuperAgentChat['errorCode'], error: `Model said ${BEARER} about ${PROMPT}` });
    watch.observe(failed);
    watch.observe({ ...failed, updatedAt: 21 });
    expect(sdk.captureException).toHaveBeenCalledTimes(1);
    const [error, context] = captured(sdk)[0]!;
    expect(error.message).toBe('Super Agent turn failed');
    expect(context.tags).toMatchObject({
      super_agent_failure: 'turn_failed',
      super_agent_error_code: 'MODEL_STREAM_CLOSED',
      conversation_id: 'chat-1',
      turn_id: 'turn-1',
      super_agent_engine: 'pilot',
    });
    expect(context.extra).toMatchObject({ thread_id: 'pilot-session-1', reconnects: 1 });
    expectNoSecrets(captured(sdk));
    watch.dispose();
  });

  it('does not report a conversation that was already failed when it appeared, but reports its next failed turn', () => {
    const report = vi.fn();
    const watch = new SuperAgentTurnWatch({ report });
    watch.observe(chat({ state: 'failed', errorCode: 'TURN_FAILED' as SuperAgentChat['errorCode'] }));
    expect(report).not.toHaveBeenCalled();
    const retry = chat({
      updatedAt: 30,
      messages: [...chat().messages, { id: 'u2', role: 'user', text: 'again', createdAt: 3, trackingTurnId: 'turn-2' }],
    });
    watch.observe(retry);
    watch.observe({ ...retry, state: 'failed', updatedAt: 31 });
    expect(report).toHaveBeenCalledTimes(1);
    expect(report).toHaveBeenCalledWith('turn_failed', expect.objectContaining({ conversationId: 'chat-1', turnId: 'turn-2', errorCode: 'unknown' }));
    watch.dispose();
  });

  it('reports a turn limit without an error code as turn_limit', () => {
    const report = vi.fn();
    const watch = new SuperAgentTurnWatch({ report });
    watch.observe(chat());
    watch.observe(chat({ state: 'failed', updatedAt: 20, turnLimitReached: true }));
    expect(report).toHaveBeenCalledWith('turn_failed', expect.objectContaining({ errorCode: 'turn_limit' }));
    watch.dispose();
  });

  it('reports stream exhaustion once per turn for the watched conversation only', () => {
    const sdk = recordingSdk();
    const watch = new SuperAgentTurnWatch();
    watch.observe(chat());
    watch.noteStreamExhausted('other-chat', { attempts: 6, reason: 'retry_budget' });
    expect(sdk.captureException).not.toHaveBeenCalled();
    for (let index = 0; index < 6; index += 1) watch.noteStreamError('chat-1');
    watch.noteStreamExhausted('chat-1', { attempts: 6, reason: 'retry_budget' });
    watch.noteStreamExhausted('chat-1', { attempts: 7, httpStatus: 404, reason: 'access_lost' });
    expect(sdk.captureException).toHaveBeenCalledTimes(1);
    const [error, context] = captured(sdk)[0]!;
    expect(error.message).toBe('Super Agent stream reconnect exhausted');
    expect(context.tags).toMatchObject({
      super_agent_failure: 'stream_reconnect_exhausted',
      super_agent_error_code: 'retry_budget',
      super_agent_stage: 'running',
      conversation_id: 'chat-1',
      turn_id: 'turn-1',
    });
    expect(context.extra).toMatchObject({ reconnects: 6 });
    expectNoSecrets(captured(sdk));
    watch.dispose();
  });

  describe('stall heartbeat (fake clock)', () => {
    let now = 0;
    beforeEach(() => {
      vi.useFakeTimers();
      now = 1_000_000;
    });
    const advance = (ms: number) => {
      now += ms;
      vi.advanceTimersByTime(ms);
    };

    it('reports once after 60 seconds without streamed progress, with waited seconds and reconnects', () => {
      const sdk = recordingSdk();
      const watch = new SuperAgentTurnWatch({ now: () => now });
      watch.observe(chat());
      watch.noteStreamError('chat-1');
      watch.noteStreamError('chat-1');
      advance(SUPER_AGENT_STALL_THRESHOLD_MS - 1);
      expect(sdk.captureException).not.toHaveBeenCalled();
      advance(1);
      expect(sdk.captureException).toHaveBeenCalledTimes(1);
      const [error, context] = captured(sdk)[0]!;
      expect(error.message).toBe('Super Agent stream stalled');
      expect(context.level).toBe('warning');
      expect(context.tags).toMatchObject({
        super_agent_failure: 'stream_stalled',
        super_agent_error_code: 'no_progress',
        conversation_id: 'chat-1',
        turn_id: 'turn-1',
      });
      expect(context.extra).toMatchObject({ waited_seconds: 60, reconnects: 2, thread_id: 'pilot-session-1' });
      expectNoSecrets(captured(sdk));

      // The same turn never reports again, even after progress resumes and stops again.
      watch.observe(progressed(chat(), 11, 'Working more'));
      advance(SUPER_AGENT_STALL_THRESHOLD_MS * 3);
      expect(sdk.captureException).toHaveBeenCalledTimes(1);
      watch.dispose();
    });

    it('restarts the minute whenever the streamed state changes', () => {
      const report = vi.fn();
      const watch = new SuperAgentTurnWatch({ report, now: () => now });
      let current = chat();
      watch.observe(current);
      for (let step = 1; step <= 5; step += 1) {
        advance(SUPER_AGENT_STALL_THRESHOLD_MS - 1_000);
        current = progressed(current, 10 + step, `Working ${step}`);
        watch.observe(current);
      }
      // A repeated identical snapshot (a resent full state after a reconnect) is not progress.
      advance(30_000);
      watch.observe({ ...current });
      expect(report).not.toHaveBeenCalled();
      advance(30_000);
      expect(report).toHaveBeenCalledTimes(1);
      expect(report).toHaveBeenCalledWith('stream_stalled', expect.objectContaining({ waitedSeconds: 60 }));
      watch.dispose();
    });

    it('does not report after the turn ends, while waiting for approval, or once nothing is watched', () => {
      const report = vi.fn();
      const watch = new SuperAgentTurnWatch({ report, now: () => now });
      watch.observe(chat());
      advance(30_000);
      watch.observe(chat({ state: 'idle', updatedAt: 40 }));
      advance(SUPER_AGENT_STALL_THRESHOLD_MS * 2);
      expect(report).not.toHaveBeenCalled();

      const approval = chat({
        updatedAt: 50,
        turnActivity: { phase: 'waiting_approval', startedAt: 1, updatedAt: 50 },
        messages: [...chat().messages, { id: 'u2', role: 'user', text: 'next', createdAt: 3, trackingTurnId: 'turn-2' }],
      });
      watch.observe(approval);
      advance(SUPER_AGENT_STALL_THRESHOLD_MS * 2);
      expect(report).not.toHaveBeenCalled();

      watch.observe({ ...approval, turnActivity: { phase: 'tool', startedAt: 1, updatedAt: 60 } });
      advance(30_000);
      watch.observe(null);
      advance(SUPER_AGENT_STALL_THRESHOLD_MS * 2);
      expect(report).not.toHaveBeenCalled();
      watch.dispose();
    });

    it('reports each new turn at most once and starts its count from zero', () => {
      const report = vi.fn();
      const watch = new SuperAgentTurnWatch({ report, now: () => now });
      watch.observe(chat());
      watch.noteStreamError('chat-1');
      advance(SUPER_AGENT_STALL_THRESHOLD_MS);
      expect(report).toHaveBeenCalledTimes(1);
      expect(report).toHaveBeenLastCalledWith('stream_stalled', expect.objectContaining({ turnId: 'turn-1', reconnects: 1 }));

      const next = chat({
        updatedAt: 100,
        messages: [...chat().messages, { id: 'u2', role: 'user', text: 'next', createdAt: 3, trackingTurnId: 'turn-2' }],
      });
      watch.observe(next);
      advance(SUPER_AGENT_STALL_THRESHOLD_MS);
      advance(SUPER_AGENT_STALL_THRESHOLD_MS);
      expect(report).toHaveBeenCalledTimes(2);
      expect(report).toHaveBeenLastCalledWith('stream_stalled', expect.objectContaining({ turnId: 'turn-2', reconnects: 0 }));
      watch.dispose();
    });

    it('stops its timer when disposed or when another conversation is shown', () => {
      const report = vi.fn();
      const watch = new SuperAgentTurnWatch({ report, now: () => now });
      watch.observe(chat());
      advance(30_000);
      watch.observe(chat({ id: 'chat-2', state: 'idle' }));
      advance(SUPER_AGENT_STALL_THRESHOLD_MS * 2);
      watch.observe(chat({ id: 'chat-3' }));
      watch.dispose();
      advance(SUPER_AGENT_STALL_THRESHOLD_MS * 2);
      expect(report).not.toHaveBeenCalled();
    });
  });
});
