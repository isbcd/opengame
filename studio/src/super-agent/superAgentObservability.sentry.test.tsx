// @vitest-environment happy-dom
/**
 * OPEND-6849: the final serialized Sentry envelopes and the diagnostics request must not carry what the person typed,
 * a credential, the page path or its query, a file name, or a name taken from data. Runs the real `@sentry/react` and
 * the pinned Lens plugin; only the transport and `fetch` are replaced, so the assertions read exactly what would leave
 * the browser. Two crashes happen before the SDK has loaded and are replayed from the buffer.
 */
import { createTransport } from '@sentry/core';
import * as Sentry from '@sentry/react';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import {
  flushBrowserObservability,
  initBrowserObservability,
  resetBrowserObservabilityForTests,
  waitForBrowserObservabilityReady,
  type SentryBrowserSdkLike,
} from '@openmotion/observability/browser';
import type { SuperAgentChat } from '../../../shared/super-agent';
import { SettingsSurfaceBoundary } from '../motion/SettingsSurfaceBoundary';
import { flushBrowserDiagnostics } from '../motion/diagnostics';
import { RouteErrorBoundary } from '../router/RouteErrorBoundary';
import { readCurrentProjectSource } from '../utils/readCurrentProjectSource';
import {
  SuperAgentTurnWatch,
  rememberSuperAgentTurn,
  reportSuperAgentFailure,
  resetSuperAgentObservabilityForTests,
} from './superAgentObservability';

const PROMPT = 'Planted prompt: build my castle game 帮我做一个城堡游戏';
const TICKET = 'amr-tmp-5f3c9e1d2b7a4c6e8f0a1b2c3d4e5f60';
const MARKER = 'plantedpathmarker';
/** A word the person typed, used as a property name and as an error class name. */
const TYPED_KEY = 'LilacLanternPlanted';
const TYPED_ERROR_NAME = 'QaProjectTitlePlanted';
const FILE_NAME = `${PROMPT} ${TICKET}.ts`;
const PLANTED = [
  PROMPT, 'Planted prompt', 'Planted%20prompt', 'Planted+prompt', '城堡', TICKET, '5f3c9e1d2b7a4c6e', MARKER, TYPED_KEY,
  TYPED_ERROR_NAME, 'Planted',
  ...[PROMPT, FILE_NAME, '城堡'].flatMap(text => [encodeURIComponent(text), encodeURI(text), encodeURIComponent(encodeURIComponent(text))]),
];

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const bodies: string[] = [];
const requests: { url: string; body: string }[] = [];
const roots: Root[] = [];
const containers: HTMLDivElement[] = [];
let events: Record<string, any>[] = [];
let bufferedEventCount = 0;

async function renderTree(tree: ReactNode): Promise<HTMLDivElement> {
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  containers.push(container);
  roots.push(root);
  await act(async () => root.render(tree));
  return container;
}

function Thrower({ name }: { name?: string }): never {
  const error = new Error(`${PROMPT} ${TICKET}`);
  if (name) error.name = name;
  throw error;
}

/** Throws a string, as some code does; React hands it to the boundary as is. */
function StringThrower(): never {
  // eslint-disable-next-line no-throw-literal -- what is thrown is the case under test
  throw `${PROMPT} ${TICKET}`;
}

/** Reads a missing object by a key the person typed; the engine message names the key. */
function TypedKeyReader(): null {
  const missing = undefined as unknown as Record<string, unknown>;
  void missing[TYPED_KEY];
  return null;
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
  let loadSdk!: (loaded: SentryBrowserSdkLike) => void;
  expect(initBrowserObservability({
    loader: () => new Promise<SentryBrowserSdkLike>(resolve => { loadSdk = resolve; }),
    config: { dsn: 'https://publickey@sentry.example.invalid/42', environment: 'test', tracesSampleRate: 0 },
  })).toBe(true);

  // Before the SDK has loaded: both crashes are buffered, then replayed.
  const early = await renderTree(<>
    <SettingsSurfaceBoundary><StringThrower /></SettingsSurfaceBoundary>
    <RouteErrorBoundary><TypedKeyReader /></RouteErrorBoundary>
  </>);
  expect(early.textContent).toContain('Could not load settings');
  expect(early.querySelector('[data-route-error]')).toBeTruthy();
  loadSdk(sdk);
  expect(await waitForBrowserObservabilityReady()).toBe(true);
  await flushBrowserObservability(2000);
  bufferedEventCount = parseEvents().length;

  // Breadcrumbs the later events carry: reading a project file named by what the person typed, a request with a
  // query, a navigation and a console line.
  const read = await readCurrentProjectSource('project-6849', FILE_NAME);
  expect(read.response.ok).toBe(true);
  expect(requests.some(request => request.url.endsWith(`/files/${encodeURIComponent(FILE_NAME)}`))).toBe(true);
  await fetch(`/cloud-api/super-agent/chats?prompt=${encodeURIComponent(PROMPT)}&token=${TICKET}`);
  window.history.pushState(null, '', `/agent/${MARKER}2?q=${encodeURIComponent(PROMPT)}`);
  console.warn(PROMPT, TICKET);

  const late = await renderTree(<>
    <RouteErrorBoundary><Thrower /></RouteErrorBoundary>
    <SettingsSurfaceBoundary><StringThrower /></SettingsSurfaceBoundary>
    <SettingsSurfaceBoundary><Thrower name={TYPED_ERROR_NAME} /></SettingsSurfaceBoundary>
  </>);
  expect(late.querySelector('[data-route-error]')).toBeTruthy();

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
  for (const root of roots) act(() => root.unmount());
  for (const container of containers) container.remove();
  resetBrowserObservabilityForTests();
  resetSuperAgentObservabilityForTests();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  window.history.replaceState(null, '', '/');
});

type SentEvent = Record<string, any>;

function values(event: SentEvent): { type: string; value: string }[] {
  return event.exception.values;
}

function boundaryEvents(boundary: string): SentEvent[] {
  return events.filter(event => event.tags?.error_boundary === boundary);
}

it('sends one event per boundary crash and Super Agent failure, buffered ones included', () => {
  expect(bufferedEventCount).toBe(2);
  expect(events.slice(0, 2).map(event => event.tags.error_boundary)).toEqual(['SettingsSurfaceBoundary', 'RouteErrorBoundary']);
  expect(events.map(event => event.tags?.error_boundary ?? event.tags?.super_agent_failure).sort()).toEqual([
    'RouteErrorBoundary',
    'RouteErrorBoundary',
    'SettingsSurfaceBoundary',
    'SettingsSurfaceBoundary',
    'SettingsSurfaceBoundary',
    'preview_load_failed',
    'send_failed',
    'stream_reconnect_exhausted',
    'stream_stalled',
    'turn_failed',
  ]);
});

it('leaves no prompt, credential, file name, typed name, page path or query anywhere in the serialized envelopes', () => {
  const serialized = bodies.join('\n');
  expect(serialized.length).toBeGreaterThan(0);
  for (const planted of PLANTED) expect(serialized, planted).not.toContain(planted);
});

it('names the page by its route pattern in the tag, transaction and request URL', () => {
  for (const event of events) {
    const label = event.tags.error_boundary ?? event.tags.super_agent_failure;
    expect(event.tags.route, label).toBe('/agent/:chatId');
    expect(event.transaction, label).toBe('/agent/:chatId');
    expect(event.request.url, label).toBe(`${window.location.origin}/agent/:chatId`);
    expect(Object.keys(event.request.headers ?? {}), label).toEqual(['User-Agent']);
  }
});

it('reports a thrown string as an Error naming only its kind, buffered and live', () => {
  const strings = boundaryEvents('SettingsSurfaceBoundary')
    .filter(event => values(event).some(value => value.value === 'Non-Error value thrown (string)'));
  expect(strings).toHaveLength(2);
  expect(events.indexOf(strings[0]!)).toBeLessThan(bufferedEventCount);
  expect(events.indexOf(strings[1]!)).toBeGreaterThanOrEqual(bufferedEventCount);
  for (const event of strings) {
    expect(event.message).toBeUndefined();
    expect(values(event).map(value => value.type)).toEqual(['React ErrorBoundary Error', 'Error']);
    expect(event.extra?.__serialized__).toBeUndefined();
  }
});

it('keeps the known error type and the fixed engine wording, without typed names', () => {
  const [typedKey, crash] = boundaryEvents('RouteErrorBoundary');
  expect(values(typedKey!).map(value => [value.type, value.value])).toEqual([
    ['React ErrorBoundary TypeError', 'Cannot read properties of undefined (reading [property])'],
    ['TypeError', 'Cannot read properties of undefined (reading [property])'],
  ]);
  expect(values(crash!).map(value => [value.type, value.value])).toEqual([
    ['React ErrorBoundary Error', '[redacted]'],
    ['Error', '[redacted]'],
  ]);
  const typedName = boundaryEvents('SettingsSurfaceBoundary')
    .find(event => values(event).every(value => value.value === '[redacted]'))!;
  expect(values(typedName).map(value => value.type)).toEqual(['React ErrorBoundary Error', 'Error']);
  for (const event of [typedKey!, crash!, typedName]) {
    expect(values(event).at(-1)!.stacktrace.frames.length).toBeGreaterThan(0);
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

it('carries the file read, requests, earlier crashes, navigation and console lines as text-free breadcrumbs', () => {
  const later = events.slice(bufferedEventCount);
  expect(later).toHaveLength(8);
  for (const event of later) {
    const label = event.tags.error_boundary ?? event.tags.super_agent_failure;
    const crumbs = event.breadcrumbs as { category?: string; message?: string; data?: Record<string, unknown> }[];
    expect(crumbs.every(crumb => crumb.message === undefined), label).toBe(true);
    const urls = crumbs.filter(crumb => crumb.category === 'fetch').map(crumb => crumb.data?.url);
    expect(urls, label).toEqual(expect.arrayContaining(['/api/projects/*/files/*', '/cloud-api/super-agent/chats']));
    expect(urls.every(url => url === undefined || /^\/[a-z0-9*/-]*$/.test(String(url))), label).toBe(true);
  }
  const last = events.find(event => event.tags.super_agent_failure === 'turn_failed')!;
  const crumbs = last.breadcrumbs as { category?: string; data?: Record<string, unknown> }[];
  expect(crumbs.map(crumb => crumb.category)).toEqual(expect.arrayContaining(['sentry.event', 'console', 'fetch', 'navigation']));
  expect(crumbs.find(crumb => crumb.category === 'navigation')?.data).toEqual({ from: '/agent/:chatId', to: '/agent/:chatId' });
});

it('sends boundary crash diagnostics that name only a known error type', () => {
  const diagnostics = requests.filter(request => request.url === '/motion-api/diagnostics/events');
  expect(diagnostics.length).toBeGreaterThan(0);
  const crashes = diagnostics
    .flatMap(request => (JSON.parse(request.body) as { errors: { kind: string; message: string }[] }).errors)
    .filter(event => event.kind === 'route_error' || event.kind === 'settings_error');
  // Diagnostics send a kind and message once per 30 seconds. The two later Settings crashes (a string and a typed
  // class name) therefore match the first; had either leaked text, it would have been sent as a new entry.
  expect(crashes.map(event => [event.kind, event.message])).toEqual([
    ['settings_error', 'Error'],
    ['route_error', 'TypeError'],
    ['route_error', 'Error'],
  ]);
  // Known gap kept for a follow-up: the recovery page's shared `ErrorNotice` still records `operation_error`
  // with the message. Only the two boundary kinds are asserted here.
  for (const planted of PLANTED) expect(JSON.stringify(crashes), planted).not.toContain(planted);
});
