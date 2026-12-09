import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { SuperAgentConversations } from '../../gateway/super-agent.ts';
import type { SuperAgentChat } from '../../shared/super-agent.ts';
import { fixture } from '../fixtures.ts';

type Internals = {
  active: Map<string, unknown>;
  stores: { chats: { save: (...args: unknown[]) => Promise<unknown> } };
  broadcast: (id: string, snapshot: SuperAgentChat) => void;
  newActiveTurn: (chat: SuperAgentChat, init: Record<string, unknown>) => { chat: SuperAgentChat };
  changeChat: (id: string, change: (chat: SuperAgentChat) => boolean | void) => Promise<SuperAgentChat>;
  pilotTurnDeps: (active: unknown, runtime: unknown) => { persist(): Promise<unknown> };
};

/** A conversation with a running turn held by this process, whose saves go through `save`. */
async function runningTurn(service: SuperAgentConversations, save: (real: () => Promise<unknown>) => Promise<unknown>) {
  const internals = service as unknown as Internals;
  const created = await service.create({ engine: 'codex' });
  const chat = await service.get(created.id);
  chat.state = 'running';
  const active = internals.newActiveTurn(chat, {
    startedAt: Date.now(),
    attachedDesignComments: [],
    runtime: { origin: 'http://127.0.0.1:4173' },
    limitMs: 60_000,
  });
  internals.active.set(chat.id, active);
  const realSave = internals.stores.chats.save.bind(internals.stores.chats);
  internals.stores.chats.save = (...args) => save(() => realSave(...args));
  const events: string[] = [];
  internals.broadcast = (_id, snapshot) => { events.push(`broadcast:${snapshot.state}`); };
  return { id: chat.id, active, internals, events };
}

describe('saving a running turn when the conversation store fails (OPEND-6664)', () => {
  it('shows a turn end as failed, and only after its save gave up, when the store keeps failing', () => fixture(async store => {
    const service = new SuperAgentConversations(store, { turnSaveRetryMs: 1 });
    let attempts = 0;
    const { id, events } = await runningTurn(service, async () => {
      attempts += 1;
      events.push('save');
      throw new Error('connection terminated');
    });

    const ended = await service.stop(id, undefined, 'idle');

    assert.equal(attempts, 4, 'the save is retried before the failure is reported');
    assert.equal(ended.state, 'failed');
    assert.match(ended.error ?? '', /could not be saved/);
    assert.deepEqual(events, ['save', 'save', 'save', 'save', 'broadcast:failed'], 'the end is not shown as finished before it is stored');
  }));

  it('stores a turn end that a transient store failure delayed, and shows it after', () => fixture(async store => {
    const service = new SuperAgentConversations(store, { turnSaveRetryMs: 1 });
    let attempts = 0;
    const { id, events } = await runningTurn(service, async real => {
      attempts += 1;
      events.push('save');
      if (attempts === 1) throw new Error('connection terminated');
      return real();
    });

    const ended = await service.stop(id, undefined, 'idle');

    assert.equal(ended.state, 'idle');
    assert.deepEqual(events, ['save', 'save', 'broadcast:idle']);
    assert.equal((await service.get(id)).state, 'idle', 'the stored conversation has the end');
  }));

  it('reports a change to a running turn that could not be saved instead of answering as if it were', () => fixture(async store => {
    const service = new SuperAgentConversations(store, { turnSaveRetryMs: 1 });
    const { id, internals } = await runningTurn(service, async () => { throw new Error('connection terminated'); });

    await assert.rejects(
      internals.changeChat(id, chat => { chat.title = 'Renamed'; }),
      (error: Error & { status?: number; code?: string }) => error.status === 503 && error.code === 'CONVERSATION_SAVE_FAILED',
    );
    await service.stop(id, undefined, 'cancelled');
  }));

  it('stops a cloud turn before Pilot is called when what it records cannot be saved', () => fixture(async store => {
    const service = new SuperAgentConversations(store, { turnSaveRetryMs: 1 });
    const { id, active, internals } = await runningTurn(service, async () => { throw new Error('connection terminated'); });
    (active as { abortController?: AbortController }).abortController ??= new AbortController();
    const deps = internals.pilotTurnDeps(active, { origin: 'http://127.0.0.1:4173' });

    await assert.rejects(deps.persist(), { code: 'CONVERSATION_SAVE_FAILED' });
    await service.stop(id, undefined, 'cancelled');
  }));
});
