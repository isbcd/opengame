// @vitest-environment happy-dom
// Verifies Turn-1 pre-scaffolding rules across Game, Design, and Motion modes:
// - Blank prompts without a selected template NEVER eagerly create projects on Turn 1.
// - Explicit template remixes still pre-scaffold (built-in Game templates even when signed out;
//   external Game, Design, and Motion templates gated on engineReadyForScaffold).
// - Failed external Game template sends clean up the draft and suppress game_create_result.
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { GameCard } from '../../../shared/game-contract';
import type { LocalAgent } from '../../../shared/local-agents';
import type { SuperAgentChat, SuperAgentDesignModuleId, SuperAgentResourceAttachment } from '../../../shared/super-agent';
import { designClient } from '../design/designClient';
import { NearScreenIntersectionObserver } from '../hooks/intersectionObserverTestUtils';
import { I18nProvider } from '../i18n/I18n';
import { canPreScaffoldForEngine, ConversationStream } from './ConversationStream';
import type { SuperAgentCreationModeId } from './ModeComposerControls';

const trackedEvents: { event: string; properties: Record<string, unknown> }[] = [];
vi.mock('../motion/tracking', () => ({
  trackMotion: vi.fn(async (event: string, properties: Record<string, unknown>) => {
    trackedEvents.push({ event, properties });
    return 'queued';
  }),
}));

const { loadReportingTransport } = await import('../motion/reporting');
await loadReportingTransport();

let container: HTMLDivElement | null = null;
let root: Root | null = null;

const flush = async () => {
  await act(async () => { await Promise.resolve(); await Promise.resolve(); });
};

beforeEach(() => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  trackedEvents.length = 0;
  vi.stubGlobal('IntersectionObserver', NearScreenIntersectionObserver);
  container = document.body.appendChild(document.createElement('div'));
  root = createRoot(container);
});

afterEach(() => {
  if (root) act(() => { root!.unmount(); });
  root = null;
  container?.remove();
  container = null;
  vi.unstubAllGlobals();
});

it('canPreScaffoldForEngine allows ready/unknown engines and blocks offline, uninstalled, or signed-out engines', () => {
  const readyCodex = { id: 'codex', installed: true, auth: 'signed-in' as const };
  const unknownClaude = { id: 'claude', installed: true, auth: 'unknown' as const };
  const signedOutCodex = { id: 'codex', installed: true, auth: 'signed-out' as const };
  const uninstalledOpencode = { id: 'opencode', installed: false, auth: 'signed-out' as const };

  expect(canPreScaffoldForEngine({ runtimeOnline: false, agents: [readyCodex], engine: 'codex' })).toBe(false);
  expect(canPreScaffoldForEngine({ runtimeOnline: true, agents: [signedOutCodex], engine: 'codex' })).toBe(false);
  expect(canPreScaffoldForEngine({ runtimeOnline: true, agents: [uninstalledOpencode], engine: 'opencode' })).toBe(false);
  expect(canPreScaffoldForEngine({ runtimeOnline: true, agents: [readyCodex], engine: 'claude' })).toBe(false);
  expect(canPreScaffoldForEngine({ runtimeOnline: true, agents: [], engine: 'codex' })).toBe(true);
  expect(canPreScaffoldForEngine({ runtimeOnline: true, agents: [readyCodex], engine: 'codex' })).toBe(true);
  expect(canPreScaffoldForEngine({ runtimeOnline: true, agents: [unknownClaude], engine: 'claude' })).toBe(true);
});

let nextDraftSeedId = 1;

function renderForSubmit(options: {
  agents: LocalAgent[];
  engine: string;
  onSendResult: boolean;
  chat?: SuperAgentChat;
  requestedMode?: SuperAgentCreationModeId | null;
  requestedDesignModule?: SuperAgentDesignModuleId;
  attachments?: SuperAgentResourceAttachment[];
  promptText?: string;
  gameTemplateSeed?: { id: number; game: GameCard };
}) {
  const sends: { text: string; meta?: Record<string, unknown> }[] = [];
  const draftSeedId = nextDraftSeedId++;
  const onError = vi.fn();
  const onAttachmentsChange = vi.fn();
  act(() => {
    root!.render(
      <I18nProvider initialLocale="en">
        <ConversationStream
          key={draftSeedId}
          active
          chat={options.chat ?? null}
          requestedMode={options.requestedMode === undefined ? 'game' : options.requestedMode}
          requestedDesignModule={options.requestedDesignModule ?? null}
          loading={false}
          loadFailed={false}
          sending={false}
          sidebarOpen={false}
          viewerOpen={false}
          counts={null}
          attachments={options.attachments ?? []}
          {...(options.promptText !== undefined ? { draftSeed: { id: draftSeedId, text: options.promptText } } : {})}
          {...(options.gameTemplateSeed ? { gameTemplateSeed: options.gameTemplateSeed } : {})}
          agents={options.agents}
          selection={{ engine: options.engine, model: 'default', reasoning: 'default' }}
          permissionMode="auto"
          onRetryLoad={vi.fn()}
          onOpenSidebar={vi.fn()}
          onToggleViewer={vi.fn()}
          onRenameChat={vi.fn()}
          onChangeSelection={vi.fn()}
          onChangePermissionMode={vi.fn()}
          onSend={async (text, meta) => {
            sends.push({ text, meta: meta as Record<string, unknown> });
            return options.onSendResult;
          }}
          onStop={vi.fn()}
          onApprove={vi.fn()}
          onAttachmentsChange={onAttachmentsChange}
          onOpenArtifactId={vi.fn()}
          onOpenFilePath={vi.fn()}
          onOpenWebUrl={vi.fn()}
          onCopyText={vi.fn()}
          onOpenAgentSettings={vi.fn()}
          onOpenMcp={vi.fn()}
          onError={onError}
        />
      </I18nProvider>,
    );
  });
  return { sends, onError, onAttachmentsChange };
}

async function clickSend() {
  await flush();
  const sendBtn = container!.querySelector<HTMLButtonElement>('.om-sa-send-btn');
  expect(sendBtn).toBeTruthy();
  expect(sendBtn!.disabled).toBe(false);
  await act(async () => { sendBtn!.click(); });
  await flush();
  await flush();
}

it('replaces a Design template at the attachment limit without dropping any files', async () => {
  const replacement = { kind: 'design-template', id: 'new', title: 'New design', scenario: 'prototype' } as const;
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ items: [replacement], counts: {} })));
  const files = Array.from({ length: 29 }, (_, i) => ({ kind: 'file' as const, id: String(i), title: i + '.png' }));
  const { onAttachmentsChange } = renderForSubmit({
    requestedMode: 'design',
    requestedDesignModule: 'prototype',
    agents: [{ id: 'codex', label: 'Codex', icon: 'codex', installed: true, auth: 'signed-in', models: [] }],
    engine: 'codex',
    onSendResult: true,
    attachments: [{ ...replacement, id: 'old', title: 'Old design' }, ...files],
  });
  await flush();
  const card = [...container!.querySelectorAll<HTMLButtonElement>('.om-sa-showcase-card')]
    .find(button => button.textContent?.includes('New design'))!;
  await act(async () => card.click());
  expect(onAttachmentsChange).toHaveBeenLastCalledWith([...files, replacement]);
});

function renderHome(promptText?: string, onSendResult = true) {
  return renderForSubmit({
    requestedMode: null,
    agents: [{ id: 'codex', label: 'Codex', icon: 'codex', installed: true, auth: 'signed-in', models: [] }],
    engine: 'codex',
    onSendResult,
    promptText,
    attachments: [{ id: 'logo', kind: 'file', title: 'logo.png' }],
  });
}

async function pickHomeCard(label: string) {
  const cards = [...container!.querySelectorAll<HTMLButtonElement>('.om-sa-prompt-starter-card')];
  const card = cards.find(item => item.textContent?.includes(label));
  expect(card).toBeTruthy();
  await act(async () => { card!.click(); });
  await flush();
  expect(container!.querySelector('.om-sa-home')).toBeTruthy();
  expect(container!.querySelectorAll('.om-sa-prompt-starter-card')).toHaveLength(4);
  expect(container!.querySelector('.om-sa-composer-top-bar, .om-sa-active-mode-pill')).toBeNull();
}

it('keeps manual text above one replaceable home example and retains files on cancellation', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({})));
  const { sends } = renderHome('Keep my original draft.');
  await flush();
  const editor = container!.querySelector<HTMLElement>('.om-sa-composer-editor')!;
  const lines = () => [...editor.querySelectorAll('p')].map(p => p.textContent);
  const tray = () => container!.querySelector('.om-sa-composer-chips')?.textContent;
  const selected = () => container!.querySelector('.om-sa-prompt-starter-card[aria-pressed="true"]')?.textContent;
  await pickHomeCard('Apex Drift 3D');
  expect(lines()).toEqual(['Keep my original draft.', expect.stringContaining('3D drift racer')]);
  expect(document.activeElement === editor || editor.contains(document.activeElement)).toBe(true);
  expect(selected()).toContain('Apex Drift 3D');
  await pickHomeCard('Launch film');
  expect(tray()).toContain('Launch film');
  expect(tray()).not.toContain('Remix');
  expect(lines()).toEqual(['Keep my original draft.', expect.stringContaining('product launch motion template')]);
  await pickHomeCard('Brand site');
  expect(tray()).not.toContain('Launch film');
  expect(tray()).toContain('Brand site');
  expect(lines()).toEqual(['Keep my original draft.', expect.stringContaining('SaaS landing')]);
  expect([...container!.querySelectorAll('button')].some(item => item.textContent === 'Undo')).toBe(false);
  await act(async () => { container!.querySelector<HTMLButtonElement>('.om-sa-chip-remove')!.click(); });
  await flush();
  expect(editor.textContent).toBe('Keep my original draft.');
  expect(selected()).toBeUndefined();
  expect(tray()).toBe('logo.png');
  await pickHomeCard('Archero Legend');
  expect(editor.textContent).toContain('roguelike shooter');
  await pickHomeCard('Archero Legend');
  expect(editor.textContent).toBe('Keep my original draft.');
  expect(tray()).toBe('logo.png');
  expect(selected()).toBeUndefined();
  expect(sends).toHaveLength(0);
  await pickHomeCard('Launch film');
  const random = [...container!.querySelectorAll<HTMLButtonElement>('.om-sa-inspire-btn')]
    .find(item => item.textContent?.includes('Random inspiration'))!;
  await act(async () => { random.click(); });
  await flush();
  expect(editor.textContent).not.toContain('product launch motion template');
  expect(selected()).toBeUndefined();
  expect(tray()).toBe('logo.png');
  await clickSend();
  expect(sends[0].text).toMatch(/^Keep my original draft\.\n\S/);
  expect(sends[0].meta?.mode).toBeUndefined();
  expect(sends[0].meta?.overrideAttachments).toEqual([expect.objectContaining({ id: 'logo' })]);
});

it('keeps the entire draft when the template would exceed the attachment limit', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({})));
  const { sends, onError } = renderForSubmit({
    requestedMode: null,
    agents: [{ id: 'codex', label: 'Codex', icon: 'codex', installed: true, auth: 'signed-in', models: [] }],
    engine: 'codex',
    onSendResult: true,
    attachments: Array.from({ length: 30 }, (_, i) => ({ id: String(i), kind: 'file', title: i + '.png' })),
  });
  await flush();
  await pickHomeCard('Launch film');
  await clickSend();
  expect(onError).toHaveBeenCalledWith('Remove an attachment to make room for the template.');
  expect(sends).toHaveLength(0);
  expect(container!.querySelectorAll('.om-sa-attachment-chip')).toHaveLength(31);
});

it.each([
  ['Apex Drift 3D', 'apex-drift-3d'],
  ['Archero Legend', 'archero-bow-legend'],
])('remixes only the final home game %s on Send and restores its association on failure', async (label, id) => {
  const remixes: string[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method === 'POST' && String(input).includes('/remix')) {
      remixes.push(String(input));
      return Response.json({
        game: { ...externalCommunityTemplate, id: 'copy', title: label, source: 'mine', status: 'ready', remixOf: id },
        agentInstruction: 'Edit the playable copy.',
      });
    }
    return Response.json({ games: [] });
  }));
  const { sends } = renderHome(undefined, false);
  await flush();
  await pickHomeCard('Launch film');
  await pickHomeCard(label);
  const text = container!.querySelector('.om-sa-composer-editor')?.textContent;
  expect(container!.querySelector('.om-sa-game-remix-chip')?.textContent).toContain(label);
  expect(remixes).toEqual([]);
  expect(sends).toEqual([]);
  await clickSend();
  expect(remixes).toEqual([expect.stringContaining('/games/' + id + '/remix')]);
  expect(sends[0].text).toBe(text);
  expect(sends[0].meta?.mode).toBe('game');
  expect(sends[0].meta?.overrideAttachments).toEqual([
    expect.objectContaining({ id: 'logo' }), expect.objectContaining({ kind: 'game-project' }),
  ]);
  expect(container!.querySelector('.om-sa-prompt-starter-card[aria-pressed="true"]')?.textContent).toContain(label);
  expect(container!.querySelector('.om-sa-composer-editor')?.textContent).toBe(text);
});

const externalCommunityTemplate: GameCard = {
  id: 'community-orb-dash',
  title: 'Orb Dash',
  description: 'Community neon arcade orb dash',
  genre: 'racing',
  style: null,
  setting: null,
  multiplayer: false,
  maxPlayers: 1,
  orientation: 'landscape',
  status: 'published',
  cover: null,
  playUrl: 'https://example.com/orb-dash',
  plays: 100,
  likes: 10,
  dislikes: 0,
  reaction: 0,
  favorite: false,
  source: 'community',
  external: {
    url: 'https://example.com/orb-dash',
    author: 'creator',
    postUrl: 'https://example.com/posts/orb-dash',
    model: 'gpt-5',
    embeddable: true,
  },
  remixOf: null,
  controls: 'Arrows',
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
};

it('does NOT pre-scaffold a blank Game project on Turn 1 when no template is selected even if the engine is ready', async () => {
  const fetchCalls: { url: string; method: string }[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    fetchCalls.push({ url, method });
    if (url.includes('/motion-api/games')) {
      return new Response(JSON.stringify({ games: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return new Response(JSON.stringify({}), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }));

  const { sends } = renderForSubmit({
    agents: [{ id: 'codex', label: 'Codex', icon: 'codex', installed: true, auth: 'signed-in', models: [] }],
    engine: 'codex',
    onSendResult: true,
    promptText: 'What idle and survival game templates do you have?',
  });
  await clickSend();

  expect(sends).toHaveLength(1);
  expect(sends[0].text).toContain('What idle and survival game templates do you have?');
  expect(sends[0].meta?.mode).toBe('game');
  expect(sends[0].meta?.hiddenInstructions).toContain('opendesign_project_write(action="create", studio="game")');
  expect(fetchCalls.some(call => call.method === 'POST' && /\/motion-api\/games\/?$/.test(call.url))).toBe(false);
  expect(trackedEvents.filter(e => e.event === 'game_create_result')).toHaveLength(0);
});

it('stages the selected remix in an existing chat and sends its template with the next turn', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ games: [externalCommunityTemplate] })));
  const { sends } = renderForSubmit({
    agents: [{ id: 'codex', label: 'Codex', icon: 'codex', installed: true, auth: 'signed-in', models: [] }],
    engine: 'codex',
    onSendResult: true,
    chat: {
      id: 'ongoing', title: 'Ongoing chat', engine: 'codex', permissionMode: 'auto', state: 'idle',
      createdAt: 1, updatedAt: 1, artifacts: [], approvals: [],
      messages: [{ id: 'first', role: 'user', text: 'An earlier request', createdAt: 1 }],
    },
    gameTemplateSeed: { id: 13, game: externalCommunityTemplate },
  });

  expect(container!.querySelector('.om-sa-game-remix-chip')?.textContent).toContain('Orb Dash');
  expect(sends).toHaveLength(0);
  await clickSend();
  expect(sends).toHaveLength(1);
  expect(sends[0].meta?.mode).toBe('game');
  expect(sends[0].text).toBe('Make a game based on Orb Dash.');
  expect(sends[0].meta?.hiddenInstructions).toContain('Template: Orb Dash');
});

it('skips external template gameApi.create and game_create_result when the selected engine is signed out while another agent is runnable', async () => {
  const fetchCalls: { url: string; method: string }[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    fetchCalls.push({ url, method });
    if (url.includes('/motion-api/games')) {
      return new Response(JSON.stringify({ games: [externalCommunityTemplate] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return new Response(JSON.stringify({}), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }));

  const { sends } = renderForSubmit({
    agents: [
      { id: 'codex', label: 'Codex', icon: 'codex', installed: true, auth: 'signed-out', models: [] },
      { id: 'claude', label: 'Claude', icon: 'claude', installed: true, auth: 'signed-in', models: [] },
    ],
    engine: 'codex',
    onSendResult: true,
    promptText: 'Remix Orb Dash in neon space',
    gameTemplateSeed: { id: 10, game: externalCommunityTemplate },
  });
  await clickSend();

  expect(sends).toHaveLength(1);
  expect(sends[0].text).toBe('Remix Orb Dash in neon space');
  expect(fetchCalls.some(call => call.method === 'POST' && /\/motion-api\/games\/?$/.test(call.url))).toBe(false);
  expect(trackedEvents.filter(e => e.event === 'game_create_result')).toHaveLength(0);
});

it('deletes the scaffolded external-remix draft and suppresses game_create_result when onSend returns false', async () => {
  const fetchCalls: { url: string; method: string }[] = [];
  const createdId = 'draft-orphan-001';
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    fetchCalls.push({ url, method });
    if (method === 'POST' && /\/motion-api\/games\/?$/.test(url)) {
      return new Response(JSON.stringify({
        game: {
          id: createdId,
          title: 'Orb Dash Remix',
          description: 'Orb Dash Remix',
          genre: 'racing',
          style: null,
          setting: null,
          multiplayer: false,
          maxPlayers: 1,
          orientation: 'portrait',
          playableAd: true,
          status: 'draft',
          cover: null,
          playUrl: `/api/games/${createdId}/play/index.html`,
          plays: 0,
          likes: 0,
          dislikes: 0,
          reaction: 0,
          favorite: false,
          source: 'mine',
          remixOf: null,
          controls: '',
          createdAt: '2026-12-02T00:00:00.000Z',
          updatedAt: '2026-12-02T00:00:00.000Z',
        },
        agentInstruction: `Build game ${createdId}`,
      }), { status: 201, headers: { 'Content-Type': 'application/json' } });
    }
    if (method === 'DELETE' && url.includes(`/motion-api/games/${createdId}`)) {
      return new Response(JSON.stringify({ deleted: true, id: createdId }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (url.includes('/motion-api/games')) {
      return new Response(JSON.stringify({ games: [externalCommunityTemplate] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return new Response(JSON.stringify({}), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }));

  const { sends } = renderForSubmit({
    agents: [{ id: 'codex', label: 'Codex', icon: 'codex', installed: true, auth: 'signed-in', models: [] }],
    engine: 'codex',
    onSendResult: false,
    promptText: 'Make a harder remix',
    gameTemplateSeed: { id: 11, game: externalCommunityTemplate },
  });
  await clickSend();

  expect(sends).toHaveLength(1);
  expect(fetchCalls.some(call => call.method === 'POST' && /\/motion-api\/games\/?$/.test(call.url))).toBe(true);
  expect(fetchCalls.some(call => call.method === 'DELETE' && call.url.includes(`/motion-api/games/${createdId}`))).toBe(true);
  expect(trackedEvents.filter(e => e.event === 'game_create_result')).toHaveLength(0);
});

it('reports game_create_result after external-remix onSend succeeds without deleting the draft', async () => {
  const fetchCalls: { url: string; method: string }[] = [];
  const createdId = 'draft-ok-002';
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    fetchCalls.push({ url, method });
    if (method === 'POST' && /\/motion-api\/games\/?$/.test(url)) {
      return new Response(JSON.stringify({
        game: {
          id: createdId,
          title: 'Orb Dash Remix',
          description: 'Orb Dash Remix',
          genre: 'racing',
          style: null,
          setting: null,
          multiplayer: false,
          maxPlayers: 1,
          orientation: 'portrait',
          playableAd: true,
          status: 'draft',
          cover: null,
          playUrl: `/api/games/${createdId}/play/index.html`,
          plays: 0,
          likes: 0,
          dislikes: 0,
          reaction: 0,
          favorite: false,
          source: 'mine',
          remixOf: null,
          controls: '',
          createdAt: '2026-12-02T00:00:00.000Z',
          updatedAt: '2026-12-02T00:00:00.000Z',
        },
        agentInstruction: `Build game ${createdId}`,
      }), { status: 201, headers: { 'Content-Type': 'application/json' } });
    }
    if (url.includes('/motion-api/games')) {
      return new Response(JSON.stringify({ games: [externalCommunityTemplate] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return new Response(JSON.stringify({}), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }));

  const { sends } = renderForSubmit({
    agents: [{ id: 'codex', label: 'Codex', icon: 'codex', installed: true, auth: 'signed-in', models: [] }],
    engine: 'codex',
    onSendResult: true,
    promptText: 'Remix as cyberpunk racer',
    gameTemplateSeed: { id: 12, game: externalCommunityTemplate },
  });
  await clickSend();

  expect(sends).toHaveLength(1);
  expect(fetchCalls.some(call => call.method === 'DELETE')).toBe(false);
  const creates = trackedEvents.filter(e => e.event === 'game_create_result');
  expect(creates).toHaveLength(1);
  expect(creates[0].properties.outcome).toBe('success');
  expect(creates[0].properties.create_route).toBe('remix');
  expect(creates[0].properties.game_id).toBe(createdId);
});

it('does NOT pre-scaffold blank Design or Motion projects on Turn 1, and guards Motion template pre-scaffold on engineReadyForScaffold', async () => {
  const revision = 'a'.repeat(64);
  const createDesignSpy = vi.spyOn(designClient, 'createProject').mockResolvedValue({
    project: {
      id: 'dproj-tpl-1',
      title: 'SaaS Landing',
      scenario: 'prototype',
      entry: 'index.html',
      revision: 'rev-1',
      createdAt: 1,
      updatedAt: 1,
    },
  } as any);

  const motionCreates: Array<Record<string, unknown>> = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    if (url === '/motion-api/project/status') {
      return new Response(JSON.stringify({ revision, projectId: 'project' }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (url === '/motion-api/projects' && method === 'POST') {
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      motionCreates.push(body);
      return new Response(JSON.stringify({ projectId: 'mproj-tpl-1', projectTitle: 'Launch Film', revision }), {
        status: 201,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response(JSON.stringify({ items: [], counts: {} }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }));

  try {
    // 1. Blank Design HTML prompt -> NO eager designClient.createProject
    const designBlank = renderForSubmit({
      requestedMode: 'design',
      requestedDesignModule: 'prototype',
      agents: [{ id: 'codex', label: 'Codex', icon: 'codex', installed: true, auth: 'signed-in', models: [] }],
      engine: 'codex',
      onSendResult: true,
      promptText: 'Let us discuss landing page layout options first',
    });
    await clickSend();
    expect(designBlank.sends).toHaveLength(1);
    expect(createDesignSpy).not.toHaveBeenCalled();

    // 2. Explicit Design template -> DOES pre-scaffold when engine is ready
    const designTpl = renderForSubmit({
      requestedMode: 'design',
      requestedDesignModule: 'prototype',
      attachments: [{ kind: 'design-template', id: 'saas-hero', title: 'SaaS Hero', scenario: 'prototype' }],
      agents: [{ id: 'codex', label: 'Codex', icon: 'codex', installed: true, auth: 'signed-in', models: [] }],
      engine: 'codex',
      onSendResult: true,
      promptText: 'Adapt this SaaS hero for our product',
    });
    await clickSend();
    expect(designTpl.sends).toHaveLength(1);
    expect(createDesignSpy).toHaveBeenCalledTimes(1);
    expect(createDesignSpy).toHaveBeenCalledWith(expect.objectContaining({ templateId: 'saas-hero' }));

    // 3. Blank Motion prompt -> NO eager POST /motion-api/projects
    const motionBlank = renderForSubmit({
      requestedMode: 'motion',
      agents: [{ id: 'codex', label: 'Codex', icon: 'codex', installed: true, auth: 'signed-in', models: [] }],
      engine: 'codex',
      onSendResult: true,
      promptText: 'How many motion templates exist for product launches?',
    });
    await clickSend();
    expect(motionBlank.sends).toHaveLength(1);
    expect(motionCreates).toHaveLength(0);

    // 4. Motion template with signed-out engine (BC-004 regression guard) -> NO orphan POST /motion-api/projects
    const motionSignedOut = renderForSubmit({
      requestedMode: 'motion',
      attachments: [{ kind: 'motion-template', id: 'kinetic-launch', title: 'Kinetic Launch' }],
      agents: [
        { id: 'codex', label: 'Codex', icon: 'codex', installed: true, auth: 'signed-out', models: [] },
        { id: 'claude', label: 'Claude', icon: 'claude', installed: true, auth: 'signed-in', models: [] },
      ],
      engine: 'codex',
      onSendResult: true,
      promptText: 'Use this template for our launch video',
    });
    await clickSend();
    expect(motionSignedOut.sends).toHaveLength(1);
    expect(motionCreates).toHaveLength(0);

    // 5. Motion template with ready engine -> DOES pre-scaffold with templateId
    const motionReady = renderForSubmit({
      requestedMode: 'motion',
      attachments: [{ kind: 'motion-template', id: 'kinetic-launch', title: 'Kinetic Launch' }],
      agents: [{ id: 'codex', label: 'Codex', icon: 'codex', installed: true, auth: 'signed-in', models: [] }],
      engine: 'codex',
      onSendResult: true,
      promptText: 'Use this template for our launch video',
    });
    await clickSend();
    expect(motionReady.sends).toHaveLength(1);
    expect(motionCreates).toHaveLength(1);
    expect(motionCreates[0].templateId).toBe('kinetic-launch');
    expect(motionReady.sends[0].meta?.initialArtifact).toMatchObject({ kind: 'motion-project', projectId: 'mproj-tpl-1' });

    // The home composer should reuse the same template paths only after Send.
    const motionHome = renderHome('Use my logo.\nKeep it blue.\n');
    await flush();
    expect(container!.querySelector('.om-sa-composer-editor')?.textContent).toContain('Keep it blue.');
    await pickHomeCard('Apex Drift 3D');
    await pickHomeCard('Launch film');
    expect(motionCreates).toHaveLength(1);
    expect(motionHome.sends).toHaveLength(0);
    await clickSend();
    expect(motionCreates).toHaveLength(2);
    expect(motionCreates[1].templateId).toBe('motion-e6ac921a-f56f-4170-a2be-938cec5d028b');
    expect(motionHome.sends[0].text).toMatch(/^Use my logo\.\nKeep it blue\.\nCustomize this product launch/);
    expect(motionHome.sends[0].meta?.mode).toBe('motion');
    expect(motionHome.sends[0].meta?.initialArtifact).toMatchObject({ kind: 'motion-project' });

    const designHome = renderHome('Preserve the original layout.');
    await flush();
    expect(container!.querySelector('.om-sa-composer-editor')?.textContent).toBe('Preserve the original layout.');
    await pickHomeCard('Launch film');
    await pickHomeCard('Brand site');
    expect(createDesignSpy).toHaveBeenCalledTimes(1);
    await clickSend();
    expect(motionCreates).toHaveLength(2);
    expect(createDesignSpy).toHaveBeenLastCalledWith(expect.objectContaining({ scenario: 'prototype', templateId: 'saas-landing' }));
    expect(designHome.sends[0].text).toMatch(/^Preserve the original layout\.\nCustomize this SaaS/);
    expect(designHome.sends[0].meta?.mode).toBe('design');
    expect(designHome.sends[0].meta?.initialArtifact).toMatchObject({ kind: 'design-project' });
    expect(designHome.sends[0].meta?.overrideAttachments).toEqual([
      expect.objectContaining({ kind: 'design-template' }),
      expect.objectContaining({ id: 'logo' }),
      expect.objectContaining({ kind: 'design-project' }),
    ]);
  } finally {
    createDesignSpy.mockRestore();
  }
});

it('still materializes a playable built-in template remix copy when the selected engine is signed out', async () => {
  const fetchCalls: { url: string; method: string }[] = [];
  const remixedId = 'remix-copy-003';
  const localTemplate: GameCard = {
    id: 'lantern-hop',
    title: 'Lantern Hop',
    description: 'Hop across lanterns',
    genre: 'platformer',
    style: 'pixel',
    setting: null,
    multiplayer: false,
    maxPlayers: 1,
    orientation: 'landscape',
    status: 'published',
    cover: null,
    playUrl: '/api/games/lantern-hop/play/index.html',
    plays: 10,
    likes: 2,
    dislikes: 0,
    reaction: 0,
    favorite: false,
    source: 'template',
    remixOf: null,
    controls: 'Arrow keys',
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
  };
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    fetchCalls.push({ url, method });
    if (method === 'POST' && url.includes('/motion-api/games/lantern-hop/remix')) {
      return new Response(JSON.stringify({
        game: {
          ...localTemplate,
          id: remixedId,
          source: 'mine',
          status: 'draft',
          remixOf: 'lantern-hop',
          playUrl: `/api/games/${remixedId}/play/index.html`,
        },
        agentInstruction: `Remix game ${remixedId}`,
      }), { status: 201, headers: { 'Content-Type': 'application/json' } });
    }
    if (url.includes('/motion-api/games')) {
      return new Response(JSON.stringify({ games: [localTemplate] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return new Response(JSON.stringify({}), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }));

  const { sends } = renderForSubmit({
    agents: [
      { id: 'codex', label: 'Codex', icon: 'codex', installed: true, auth: 'signed-out', models: [] },
      { id: 'claude', label: 'Claude', icon: 'claude', installed: true, auth: 'signed-in', models: [] },
    ],
    engine: 'codex',
    onSendResult: true,
    gameTemplateSeed: { id: 1, game: localTemplate },
  });
  await clickSend();

  expect(fetchCalls.some(call => call.method === 'POST' && call.url.includes('/motion-api/games/lantern-hop/remix'))).toBe(true);
  expect(sends).toHaveLength(1);
  expect(sends[0].meta?.initialArtifact).toMatchObject({ kind: 'game-project', projectId: remixedId });
});

it('keeps the playable built-in template remix copy on disk when onSend fails so initialArtifact stays resolvable', async () => {
  const fetchCalls: { url: string; method: string }[] = [];
  const remixedId = 'remix-copy-keep-004';
  const localTemplate: GameCard = {
    id: 'lantern-hop',
    title: 'Lantern Hop',
    description: 'Hop across lanterns',
    genre: 'platformer',
    style: 'pixel',
    setting: null,
    multiplayer: false,
    maxPlayers: 1,
    orientation: 'landscape',
    status: 'published',
    cover: null,
    playUrl: '/api/games/lantern-hop/play/index.html',
    plays: 10,
    likes: 2,
    dislikes: 0,
    reaction: 0,
    favorite: false,
    source: 'template',
    remixOf: null,
    controls: 'Arrow keys',
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
  };
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    fetchCalls.push({ url, method });
    if (method === 'POST' && url.includes('/motion-api/games/lantern-hop/remix')) {
      return new Response(JSON.stringify({
        game: {
          ...localTemplate,
          id: remixedId,
          source: 'mine',
          status: 'draft',
          remixOf: 'lantern-hop',
          playUrl: `/api/games/${remixedId}/play/index.html`,
        },
        agentInstruction: `Remix game ${remixedId}`,
      }), { status: 201, headers: { 'Content-Type': 'application/json' } });
    }
    if (url.includes('/motion-api/games')) {
      return new Response(JSON.stringify({ games: [localTemplate] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return new Response(JSON.stringify({}), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }));

  const { sends } = renderForSubmit({
    agents: [
      { id: 'codex', label: 'Codex', icon: 'codex', installed: true, auth: 'signed-out', models: [] },
      { id: 'claude', label: 'Claude', icon: 'claude', installed: true, auth: 'signed-in', models: [] },
    ],
    engine: 'codex',
    onSendResult: false,
    gameTemplateSeed: { id: 2, game: localTemplate },
  });
  await clickSend();

  expect(fetchCalls.some(call => call.method === 'POST' && call.url.includes('/motion-api/games/lantern-hop/remix'))).toBe(true);
  expect(fetchCalls.some(call => call.method === 'DELETE')).toBe(false);
  expect(sends).toHaveLength(1);
  expect(sends[0].meta?.initialArtifact).toMatchObject({ kind: 'game-project', projectId: remixedId });
});
