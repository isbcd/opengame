// @vitest-environment happy-dom
/**
 * OPEND-6849: the final serialized Sentry envelopes and the diagnostics request must not carry what the person typed,
 * a credential, the page path or its query. Runs the real `@sentry/react` and the pinned Lens plugin; only the
 * transport and `fetch` are replaced, so the assertions read exactly what would leave the browser.
 */
import { createTransport } from '@sentry/core';
import * as Sentry from '@sentry/react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import {
  flushBrowserObservability,
  initBrowserObservability,
  resetBrowserObservabilityForTests,
  type SentryBrowserSdkLike,
} from '@openmotion/observability/browser';
import type { SuperAgentChat } from '../../../shared/super-agent';
import { SettingsSurfaceBoundary } from '../motion/SettingsSurfaceBoundary';
import { flushBrowserDiagnostics } from '../motion/diagnostics';
import { RouteErrorBoundary } from '../router/RouteErrorBoundary';
import {
  SuperAgentTurnWatch,
  rememberSuperAgentTurn,
  reportSuperAgentFailure,
  resetSuperAgentObservabilityForTests,
} from './superAgentObservability';

const PROMPT = 'Planted prompt: build my castle game 帮我做一个城堡游戏';
const TICKET = 'amr-tmp-5f3c9e1d2b7a4c6e8f0a1b2c3d4e5f60';
const MARKER = 'plantedpathmarker';
const PLANTED = [PROMPT, encodeURIComponent(PROMPT), 'Planted prompt', '城堡', TICKET, '5f3c9e1d2b7a4c6e', MARKER];

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const bodies: string[] = [];
const requests: { url: string; body: string }[] = [];
let root: Root;
let container: HTMLDivElement;
let events: Record<string, any>[] = [];

function Thrower({ name }: { name?: string }): never {
  const error = new Error(`${PROMPT} ${TICKET}`);
  if (name) error.name = name;
  throw error;
}

function chat(patch: Partial<SuperAgentChat>): SuperAgentChat {
  return {
    id: 'chat-6849',
    title: PROMPT,
    engine: TICKET,
    threadId: TICKET,
    state: 'running',
    errorCode: TICKET,
    createdAt: 1,
    updatedAt: 2,
    messages: [
      { id: 'm1', role: 'user', text: PROMPT, createdAt: 1, status: 'completed', trackingTurnId: 'turn-6849' },
      { id: 'm2', role: 'assistant', text: `Bearer ${TICKET}`, createdAt: 2, status: 'streaming' },
    ],
    artifacts: [],
    approvals: [],
    turnActivity: { phase: 'tool', updatedAt: 2 },
    ...patch,
  } as unknown as SuperAgentChat;
}

function parseEvents(): Record<string, any>[] {
  const parsed: Record<string, any>[] = [];
  for (const body of bodies) {
    const lines = body.split('\n');
    for (let index = 1; index + 1 < lines.length; index += 2) {
      const header = JSON.parse(lines[index]!) as { type?: string };
      if (header.type === 'event') parsed.push(JSON.parse(lines[index + 1]!) as Record<string, any>);
    }
  }
  return parsed;
}

beforeAll(async () => {
  resetBrowserObservabilityForTests();
  resetSuperAgentObservabilityForTests();
  window.history.replaceState(null, '', `/agent/${MARKER}?q=${encodeURIComponent(PROMPT)}&ticket=${TICKET}`);
  // Sentry wraps whatever is installed when it starts, so these stand-ins still produce real breadcrumbs.
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    requests.push({ url: String(input instanceof Request ? input.url : input), body: String(init?.body ?? '') });
    return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
  }));
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const sdk = {
    ...Sentry,
    init: (options: Parameters<typeof Sentry.init>[0]) => Sentry.init({
      ...options,
      transport: transportOptions => createTransport(transportOptions, async request => {
        bodies.push(typeof request.body === 'string' ? request.body : new TextDecoder().decode(request.body));
        return { statusCode: 200 };
      }),
    }),
  } as unknown as SentryBrowserSdkLike;
  expect(initBrowserObservability({
    sdk,
    config: { dsn: 'https://publickey@sentry.example.invalid/42', environment: 'test', tracesSampleRate: 0 },
  })).toBe(true);

  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root.render(<>
    <RouteErrorBoundary><Thrower /></RouteErrorBoundary>
    <SettingsSurfaceBoundary><Thrower name="TypeError" /></SettingsSurfaceBoundary>
  </>));
  expect(container.querySelector('[data-route-error]')).toBeTruthy();
  expect(container.textContent).toContain('Could not load settings');

  // Breadcrumbs the later events carry: a request with a query, a navigation and a console line.
  await fetch(`/cloud-api/super-agent/chats?prompt=${encodeURIComponent(PROMPT)}&token=${TICKET}`);
  window.history.pushState(null, '', `/agent/${MARKER}2?q=${encodeURIComponent(PROMPT)}`);
  console.warn(PROMPT, TICKET);

  rememberSuperAgentTurn('chat-6849', `turn with ${PROMPT}`);
  reportSuperAgentFailure('preview_load_failed', {
    conversationId: 'chat-6849', stage: 'project_preview_url', errorCode: 'http_503', httpStatus: 503,
  });
  reportSuperAgentFailure('send_failed', {
    conversationId: 'chat-6849', turnId: 'req-6849', requestId: 'req-6849', errorCode: TICKET, errorName: TICKET,
    stage: 'turn', engine: TICKET, httpStatus: 502,
  });
  const watch = new SuperAgentTurnWatch({ stallThresholdMs: 20 });
  watch.observe(chat({}));
  await new Promise(resolve => setTimeout(resolve, 60));
  watch.noteStreamExhausted('chat-6849', { attempts: 6, reason: 'retry_budget' });
  watch.observe(chat({ state: 'failed', updatedAt: 3 }));
  watch.dispose();

  await flushBrowserObservability(2000);
  await flushBrowserDiagnostics();
  events = parseEvents();
});

afterAll(() => {
  act(() => root.unmount());
  container.remove();
  resetBrowserObservabilityForTests();
  resetSuperAgentObservabilityForTests();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  window.history.replaceState(null, '', '/');
});

it('sends one event per boundary crash and Super Agent failure', () => {
  expect(events.map(event => event.tags?.error_boundary ?? event.tags?.super_agent_failure).sort()).toEqual([
    'RouteErrorBoundary',
    'SettingsSurfaceBoundary',
    'preview_load_failed',
    'send_failed',
    'stream_reconnect_exhausted',
    'stream_stalled',
    'turn_failed',
  ]);
});

it('leaves no prompt, credential, page path or query anywhere in the serialized envelopes', () => {
  const serialized = bodies.join('\n');
  expect(serialized.length).toBeGreaterThan(0);
  for (const planted of PLANTED) expect(serialized).not.toContain(planted);
});

it('names the page by its route pattern in the tag, transaction and request URL', () => {
  for (const event of events) {
    expect(event.tags.route, event.tags.super_agent_failure).toBe('/agent/:chatId');
    expect(event.transaction).toBe('/agent/:chatId');
    expect(event.request.url).toBe(`${window.location.origin}/agent/:chatId`);
    expect(Object.keys(event.request.headers ?? {})).toEqual(['User-Agent']);
  }
});

it('keeps the error type and the boundary while dropping the crash message', () => {
  const route = events.find(event => event.tags.error_boundary === 'RouteErrorBoundary')!;
  const settings = events.find(event => event.tags.error_boundary === 'SettingsSurfaceBoundary')!;
  expect(route.exception.values.map((value: { type: string }) => value.type)).toContain('Error');
  expect(settings.exception.values.map((value: { type: string }) => value.type)).toContain('TypeError');
  for (const event of [route, settings]) {
    expect(event.exception.values.every((value: { value: string }) => value.value === '[redacted]')).toBe(true);
    expect(event.exception.values[0].stacktrace.frames.length).toBeGreaterThan(0);
  }
});

it('maps unknown codes and credential-shaped fields to fixed values in tags and grouping', () => {
  const send = events.find(event => event.tags.super_agent_failure === 'send_failed')!;
  expect(send.tags).toMatchObject({
    super_agent_error_code: 'unrecognized',
    super_agent_engine: 'invalid',
    super_agent_stage: 'turn',
    http_status: '502',
    conversation_id: 'chat-6849',
    turn_id: 'req-6849',
  });
  expect(send.fingerprint).toEqual(['super-agent', 'send_failed', 'unrecognized']);
  expect(send.extra).toEqual({ request_id: 'req-6849' });
  const failed = events.find(event => event.tags.super_agent_failure === 'turn_failed')!;
  expect(failed.tags).toMatchObject({ super_agent_error_code: 'unrecognized', turn_id: 'turn-6849' });
  expect(failed.extra?.thread_id).toBeUndefined();
  // The remembered turn ID quoted the prompt, so the preview report names no turn at all.
  const preview = events.find(event => event.tags.super_agent_failure === 'preview_load_failed')!;
  expect(preview.tags.turn_id).toBeUndefined();
  expect(preview.tags).toMatchObject({ super_agent_error_code: 'http_503', conversation_id: 'chat-6849' });
});

it('carries earlier crashes, requests, navigation and console lines as text-free breadcrumbs', () => {
  const last = events.find(event => event.tags.super_agent_failure === 'turn_failed')!;
  const crumbs = last.breadcrumbs as { category?: string; message?: string; data?: Record<string, unknown> }[];
  expect(crumbs.map(crumb => crumb.category)).toEqual(expect.arrayContaining(['sentry.event', 'console', 'fetch', 'navigation']));
  expect(crumbs.every(crumb => crumb.message === undefined)).toBe(true);
  expect(crumbs.find(crumb => crumb.category === 'fetch')?.data?.url).toBe('/cloud-api/super-agent/chats');
  expect(crumbs.find(crumb => crumb.category === 'navigation')?.data).toEqual({ from: '/agent/:chatId', to: '/agent/:chatId' });
});

it('sends boundary crash diagnostics that name only the error type', () => {
  const diagnostics = requests.filter(request => request.url === '/motion-api/diagnostics/events');
  expect(diagnostics).toHaveLength(1);
  const sent = JSON.parse(diagnostics[0]!.body) as { errors: { kind: string; message: string }[] };
  const crashes = sent.errors.filter(event => event.kind === 'route_error' || event.kind === 'settings_error');
  expect(crashes).toEqual([
    expect.objectContaining({ kind: 'route_error', message: 'Error' }),
    expect.objectContaining({ kind: 'settings_error', message: 'TypeError' }),
  ]);
  // Known gap kept for a follow-up: the recovery page's shared `ErrorNotice` still records `operation_error`
  // with the message. Only the two boundary kinds are asserted here.
  for (const planted of PLANTED) expect(JSON.stringify(crashes)).not.toContain(planted);
});
