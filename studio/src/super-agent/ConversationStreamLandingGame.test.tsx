// @vitest-environment happy-dom
import { container, flush, renderForSubmit, clickSend, pickHomeCard } from './conversationSubmit.testHarness';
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
