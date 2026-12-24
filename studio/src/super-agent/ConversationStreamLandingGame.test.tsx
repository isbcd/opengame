// @vitest-environment happy-dom
import { container, flush, renderForSubmit, clickSend, pickHomeCard } from './conversationSubmit.testHarness';
import { createRoot } from 'react-dom/client';
import { safeSessionStorage } from '../utils/safeStorage';
import { useLandingDraft } from './useLandingDraft';
import { consumeSuperAgentHandoff } from '../motion/superAgentHandoff';
import { buildHandoffDraftSeed, type LandingEntry } from './optimisticHandoff';
import { $getRoot, getNearestEditorFromDOMNode } from 'lexical';
import { act } from 'react';
import { expect, it, vi } from 'vitest';
import type { LocalAgent } from '../../../shared/local-agents';
import type { SuperAgentResourceAttachment } from '../../../shared/super-agent';
import * as gameCatalog from '../motion/game/gameCatalog';
import { setCachedCloudDisklessMode } from '../utils/cloudRuntime';

it('landing regression: uses the prepared landing ID on a manual cloud game turn', async () => {
  setCachedCloudDisklessMode(true);
  try {
    const agents: LocalAgent[] = [{ id: 'codex', label: 'Codex', icon: 'codex', installed: true, auth: 'signed-in', models: [] }];
    const brief = renderForSubmit({ agents, engine: 'codex', onSendResult: true,
      draftSeed: { text: 'Cyberpunk', mode: 'game', requestId: 'landing', prepareLanding: () => 'landing' } });
    await clickSend();
    expect(brief.sends[0]?.meta).toMatchObject({ mode: 'game', requestId: 'landing' });
  } finally {
    setCachedCloudDisklessMode(null);
  }
});

const landingOptions = {
  requestedMode: null,
  agents: [{ id: 'codex', label: 'Codex', icon: 'codex', installed: true, auth: 'signed-in', models: [] }] as LocalAgent[],
  engine: 'codex',
};

it('associates the landing draft with the template copy before sending and retries with the same ID', async () => {
  const template = gameCatalog.bundledGames.find(game => game.id === 'apex-drift-3d')!;
  const publicationId = 'ebefbc63-f55e-4d9f-95b7-202570c11aef';
  const requests: Record<string, unknown>[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if ((!init?.method || init.method === 'GET') && url.includes('/games/apex-drift-3d/card')) {
      return Response.json({ ...template, templatePublicationId: publicationId });
    }
    if (init?.method === 'POST' && url.includes('/games/apex-drift-3d/remix')) {
      requests.push(JSON.parse(String(init.body)) as Record<string, unknown>);
      return Response.json({
        game: { ...template, id: 'racing-copy', source: 'mine', remixOf: template.id, status: 'ready' },
        agentInstruction: 'Edit racing-copy',
      });
    }
    return Response.json({ games: [] });
  }));
  setCachedCloudDisklessMode(true);
  try {
    const prepare = vi.fn((_text: string, _files: SuperAgentResourceAttachment[], game?: { id: string }) => game!.id);
    const { sends } = renderForSubmit({
      ...landingOptions, onSendResult: false,
      draftSeed: { text: 'Use a winter track.', requestId: 'landing', prepareLanding: prepare },
    });
    await flush();
    await pickHomeCard('Apex Drift 3D game');
    expect(requests).toHaveLength(0);
    await clickSend();
    expect(sends[0].text).toContain('Use a winter track.');
    const id = requests[0].requestId;
    expect(id).toMatch(/^og-first:/);
    expect(prepare).toHaveBeenCalledWith(expect.stringContaining('Use a winter track.'), [], expect.objectContaining({ id }));
    expect(sends[0].meta?.requestId).toBe(id);
    await clickSend();
    expect(prepare).toHaveBeenCalledTimes(2);
    expect(sends.map(send => send.meta?.requestId)).toEqual([id, id]);
  } finally { setCachedCloudDisklessMode(null); }
});

it('prepares only once on double click and keeps the ID on retry', async () => {
  setCachedCloudDisklessMode(true);
  try {
    const prepare = vi.fn(() => 'landing');
    const brief = renderForSubmit({
      ...landingOptions, onSendResult: false,
      draftSeed: { text: 'test', requestId: 'landing', prepareLanding: prepare },
    });
    await flush();
    const send = container!.querySelector<HTMLButtonElement>('.om-sa-send-btn')!;
    await act(async () => { send.click(); send.click(); });
    await flush();
    expect(brief.sends).toHaveLength(1);
    await clickSend();
    expect(prepare).toHaveBeenCalledTimes(2);
    expect(brief.sends.map(x => x.meta?.requestId)).toEqual(['landing', 'landing']);
  } finally { setCachedCloudDisklessMode(null); }
});

it('blocks a recovered upload beyond the attachment limit without clearing or preparing the draft', async () => {
  const files = Array.from({ length: 30 }, (_, i) => ({ id: String(i), kind: 'file' as const, title: i + '.png' }));
  const recovered = { id: 'retry', kind: 'file' as const, title: 'first' };
  const prepare = vi.fn(() => 'landing');
  const brief = renderForSubmit({
    ...landingOptions, onSendResult: true, attachments: [...files, recovered],
    draftSeed: { text: 'Keep my draft', requestId: 'landing', prepareLanding: prepare },
  });
  await clickSend();
  expect(brief.sends).toHaveLength(0);
  expect(prepare).not.toHaveBeenCalled();
  expect(brief.errors).toEqual(['Limit of 30 files reached']);
  expect(brief.onAttachmentsChange).not.toHaveBeenCalled();
  expect(container!.querySelector('.om-sa-composer-editor')?.textContent).toContain('Keep my draft');
});

it.each(['timeout', 'reload', 'reload-pick', 'send-reload-pick', 'edit', 'replace', 'user', 'workspace', 'logout'])('restores a landing template after %s', async scenario => {
  const template = gameCatalog.bundledGames.find(game => game.id === 'apex-drift-3d')!;
  const publicationId = 'ebefbc63-f55e-4d9f-95b7-202570c11aef';
  const requests: string[] = [];
  const copies = new Map<string, string>();
  const other = gameCatalog.bundledGames.find(game => game.id === 'archero-bow-legend')!;
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const card = url.includes('/games/archero-bow-legend/') ? other : template;
    if (url.includes('/games/' + card.id + '/card')) return Response.json({ ...card, templatePublicationId: publicationId });
    if (init?.method === 'POST' && url.includes('/games/' + card.id + '/remix')) {
      requests.push(JSON.parse(String(init.body)).requestId);
      const id = requests.at(-1)!;
      if (!copies.has(id)) copies.set(id, 'copy-' + (copies.size + 1));
      if (requests.length === 1 && scenario !== 'send-reload-pick') throw new TypeError('lost copy response');
      return Response.json({
        game: { ...card, id: copies.get(id), source: 'mine', remixOf: card.id, status: 'ready' },
        agentInstruction: 'Edit the copy',
      });
    }
    return Response.json({ games: [] });
  }));
  setCachedCloudDisklessMode(true);
  const owner = { appUserId: 'a', userId: 'u', workspaceId: 'w' };
  const identify = async () => scenario === 'logout' ? 'signed-out' as const : {
    ...owner, userId: scenario === 'user' ? 'u2' : 'u', workspaceId: scenario === 'workspace' ? 'w2' : 'w',
  };
  const hook = createRoot(document.createElement('div'));
  let draft!: ReturnType<typeof useLandingDraft>;
  function Hook({ active }: { active: boolean }) {
    draft = useLandingDraft({
      active, cloudGuest: false, cloudAccountEpoch: 1, chatId: null, applyPendingHandoff: () => {},
    }, identify);
    return null;
  }
  const old = window.location.href;
  const storage = safeSessionStorage()!;
  try {
    window.history.replaceState({}, '', '/agent');
    storage.clear();
    consumeSuperAgentHandoff();
    await act(async () => hook.render(<Hook key="one" active={false} />));
    const entry: LandingEntry = { prompt: 'Use a winter track.', requestId: 'landing', newChat: true, autoSend: false };
    expect(draft.remember(owner, entry, false, [], [])).toBe(true);
    const render = (payload: LandingEntry, replace = false) => renderForSubmit({
      ...landingOptions, onSendResult: false, draftSeed: buildHandoffDraftSeed(1, payload), onLandingEditor: draft.onEditor,
      gameTemplateSeed: replace ? { id: 2, game: other } : undefined,
    });
    const first = render(entry);
    await flush();
    await pickHomeCard('Apex Drift 3D game');
    await clickSend();
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatch(/^og-first:/);
    expect(first.sends).toHaveLength(scenario === 'send-reload-pick' ? 1 : 0);
    if (first.sends.length) expect(first.sends[0].meta?.requestId).toBe(requests[0]);
    if (scenario === 'timeout') {
      await clickSend();
      expect(requests).toEqual([requests[0], requests[0]]);
      expect(first.sends[0].meta?.requestId).toBe(requests[0]);
      return;
    }
    await act(async () => hook.render(<Hook key="two" active />));
    await flush();
    const restored = consumeSuperAgentHandoff();
    if (['user', 'workspace', 'logout'].includes(scenario)) {
      expect(restored).toBeNull();
      expect(storage.getItem('om:studio:landing-draft:v1')).toBeNull();
      return;
    }
    expect(restored?.prompt).toBe('Use a winter track.');
    const second = render(restored!, scenario === 'replace');
    await flush();
    expect(container!.querySelector('.om-sa-game-remix-chip')).toBeTruthy();
    if (scenario.endsWith('pick')) await pickHomeCard('Apex Drift 3D game');
    if (scenario === 'edit') {
      const editor = container!.querySelector<HTMLElement>('.om-sa-composer-editor')!;
      await act(async () => {
        getNearestEditorFromDOMNode(editor)!.update(() => { $getRoot().selectEnd().insertText(' Add snow.'); });
      });
    }
    await clickSend();
    if (scenario === 'edit' || scenario === 'replace') {
      expect(copies.size).toBe(2);
      expect(requests[1]).not.toBe(requests[0]);
      expect(second.sends[0].meta?.requestId).toBe(requests[1]);
      return;
    }
    expect(copies.size).toBe(1);
    expect(second.sends[0].text.split('Build a portrait 3D drift racer')).toHaveLength(2);
    expect(second.sends[0].meta?.initialArtifact).toMatchObject({ projectId: 'copy-1' });
    expect(requests).toEqual([requests[0], requests[0]]);
    expect(second.sends[0].meta?.requestId).toBe(requests[0]);
  } finally {
    await act(async () => hook.unmount());
    window.history.replaceState({}, '', old);
    storage.clear();
    setCachedCloudDisklessMode(null);
  }
});

it('sends all remaining files after removing one from a recovered tray of 31', async () => {
  const attachments = Array.from({ length: 31 }, (_, i) => ({ id: String(i), kind: 'file' as const, title: i + '.png' }));
  const prepare = vi.fn(() => 'landing');
  const brief = renderForSubmit({
    ...landingOptions, onSendResult: true, attachments,
    draftSeed: { text: 'Keep my draft', requestId: 'landing', prepareLanding: prepare },
  });
  await clickSend();
  expect(brief.sends).toHaveLength(0);
  const chip = container!.querySelector('.om-sa-attachment-chip')!;
  await act(async () => chip.querySelector<HTMLButtonElement>('.om-sa-chip-remove')!.click());
  await clickSend();
  expect(brief.sends[0].meta?.overrideAttachments).toEqual(attachments.slice(1));
  expect(prepare).toHaveBeenCalledTimes(1);
});
