// Mounting a conversation's project into its running Pilot session (OPEND-6489) with pilot-sdk 0.6 `mountProject`
// (OPEND-6526).
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createPilotSessions, mountPinnedSessionReference, mountSessionProject, PilotSessionError, type PilotProjectMountInput, type PilotSessionsClient } from '../gateway/cloud/pilot/sessions.ts';
import { PILOT_INSTRUCTIONS_VERSION } from '../gateway/cloud/pilot/instructions.ts';
import { setGameShelfForTesting, type ShelfClient } from '../gateway/cloud/shelf/client.ts';
import { memoryChatProjectStore } from '../gateway/chat-project-bindings.ts';
import { projectMountPath } from '../shared/agent-projects.ts';
import type { SuperAgentChat } from '../shared/super-agent.ts';

const project = { projectId: 'game-1', shelfProjectId: 'shelf-1', access: 'rw' as const };

function client(answer: (input: PilotProjectMountInput) => unknown) {
  const calls: Array<{ sessionId: string; input: PilotProjectMountInput }> = [];
  return {
    calls,
    async mountProject(sessionId: string, input: PilotProjectMountInput) {
      calls.push({ sessionId, input });
      return answer(input) as never;
    },
  };
}

const code = (expected: string) => (error: unknown) => {
  assert.ok(error instanceof PilotSessionError);
  assert.equal(error.code, expected);
  return true;
};

describe('mountSessionProject (OPEND-6489)', () => {
  it('asks Pilot to mount the project under its own ID and returns the mount Pilot reports', async () => {
    const pilot = client(input => ({ ...input, path: '/workspace/projects/game-1/', writable: true }));
    const mount = await mountSessionProject(pilot, 'session-1', project);
    assert.deepEqual(pilot.calls, [{ sessionId: 'session-1', input: { shelfProjectId: 'shelf-1', name: 'game-1', access: 'rw' } }]);
    assert.deepEqual(mount, { name: 'game-1', shelfProjectId: 'shelf-1', access: 'rw', path: '/workspace/projects/game-1/', writable: true });

    const reference = client(input => ({ ...input, path: '/workspace/refs/game-1/', writable: false }));
    assert.equal((await mountSessionProject(reference, 'session-1', { ...project, access: 'ro' })).path, '/workspace/refs/game-1/');
  });

  it('refuses a mount Pilot put somewhere else or with other access', async () => {
    for (const wrong of [
      { path: '/workspace/shelf-1/', writable: true },
      { path: '/workspace/refs/game-1/', writable: true },
      { path: '/workspace/projects/game-1/', writable: false },
      { path: '/workspace/projects/game-1/', writable: true, shelfProjectId: 'shelf-2' },
    ]) {
      const pilot = client(input => ({ ...input, ...wrong }));
      await assert.rejects(mountSessionProject(pilot, 'session-1', project), code('project_binding_unverified'), JSON.stringify(wrong));
    }
  });

  it('says so when the project is not in Shelf', async () => {
    const pilot = client(() => ({}));
    await assert.rejects(mountSessionProject(pilot, 'session-1', { projectId: 'motion-1', access: 'rw' }), code('project_binding_unverified'));
    assert.equal(pilot.calls.length, 0);
  });
});

describe('pinned Pilot references', () => {
  const reference = { projectId: '_checks_a', shelfProjectId: 'shelf-checks', access: 'ro' as const };
  const exact = {
    name: reference.projectId, shelfProjectId: reference.shelfProjectId,
    path: '/workspace/refs/_checks_a/', mountPath: '/workspace/refs/_checks_a',
    access: 'ro', mode: 'ro', writable: false, revision: '1', mountedRevision: 1,
  };
  const check = (mounts: unknown[], answer: () => unknown = () => exact, sessionId = 's1', state = 'running') => ({
    ...client(answer),
    async getSession() { return { sessionId, mounts, state } as never; },
  });
  const prepare = (pilot: ReturnType<typeof check>) => mountPinnedSessionReference(pilot, 's1', reference, '1');
  const unverified = code('project_binding_unverified');

  it('pins the verified revision once and reuses the same reference even at capacity', async () => {
    const mounts: unknown[] = Array.from({ length: 6 }, (_, i) => ({ name: 'project-' + i }));
    const pilot = check(mounts);
    const first = await prepare(pilot);
    assert.equal(first.path, exact.path);
    mounts.push(exact, { name: 'another-user-project' });
    assert.deepEqual(await prepare(pilot), first);
    assert.deepEqual(pilot.calls, [{ sessionId: 's1', input: {
      name: reference.projectId, shelfProjectId: reference.shelfProjectId, access: 'ro', revision: '1',
    } }]);
  });

  it('accepts either Pilot revision field when mounting or reusing a pinned reference', async () => {
    for (const response of [{ ...exact, revision: undefined }, { ...exact, mountedRevision: undefined }]) {
      assert.equal((await prepare(check([], () => response))).revision, '1');
      assert.equal((await prepare(check([response]))).revision, '1');
    }
  });

  it('leaves the last slot available and refuses a different session, duplicate bindings or an unknown revision', async () => {
    for (const pilot of [
      check(Array.from({ length: 7 }, () => ({}))), check([], undefined, 's2'),
      check([exact], undefined, 's1', 'idle'), check([], undefined, 's1', 'failed'), check([exact, exact]),
    ]) {
      await assert.rejects(prepare(pilot), unverified);
      assert.equal(pilot.calls.length, 0);
    }
    assert.equal((await prepare(check([exact], undefined, 's1', 'waiting'))).path, exact.path);
    const pilot = check([]);
    for (const revision of ['', '0', '1.0', '9007199254740992']) {
      await assert.rejects(mountPinnedSessionReference(pilot, 's1', reference, revision), unverified);
    }
    await assert.rejects(mountPinnedSessionReference(pilot, 's1', project, '1'), unverified);
    assert.equal(pilot.calls.length, 0);
  });

  it('rejects mismatches on both lookup and mount without replacing another mount', async () => {
    for (const wrong of [
      { path: '/workspace/projects/_checks_a/' }, { mountPath: '/workspace/projects/_checks_a' },
      { name: '_outputs' }, { namespace: 'other' }, { shelfProjectId: 'shelf-other' },
      { writable: true }, { access: 'rw' }, { mode: 'rw' }, { revision: '2' }, { mountedRevision: 2 },
      { revision: undefined, mountedRevision: undefined }, { revision: '01' }, { revision: '1e0' },
      { revision: undefined, mountedRevision: 0 }, { revision: undefined, mountedRevision: 1.5 },
      { revision: undefined, mountedRevision: Number.MAX_SAFE_INTEGER + 1 },
    ]) {
      const mismatched = { ...exact, ...wrong };
      const pilot = check([mismatched]);
      await assert.rejects(prepare(pilot), unverified);
      assert.equal(pilot.calls.length, 0);
      await assert.rejects(prepare(check([], () => mismatched)), unverified);
    }
  });

  it('handles concurrent 409s by checking once for the exact mount with no second POST', async () => {
    for (const same of [true, false]) {
      const mounts: unknown[] = [];
      const pilot = check(mounts, () => {
        if (same) mounts.push(exact);
        throw Object.assign(new Error('Conflict'), { code: 'mount_conflict' });
      });
      if (same) assert.equal((await prepare(pilot)).path, exact.path);
      else await assert.rejects(prepare(pilot), unverified);
      assert.equal(pilot.calls.length, 1);
    }
  });
});

describe('Pilot session reuse after prototype checks', () => {
  const digest = 'a'.repeat(64);
  const name = '_checks_' + digest;
  const scopePath = 'og/prototype-checks/' + digest;
  const reference = { name, shelfProjectId: 'shelf-helper', access: 'ro' as const, revision: '1' };
  function snapshot(input: PilotProjectMountInput & { mountedRevision?: number }) {
    const path = projectMountPath(input.name, input.access);
    return { ...input, path, mountPath: path.slice(0, -1), mode: input.access, writable: input.access === 'rw' };
  }
  async function setup(count = 6) {
    const projects = memoryChatProjectStore();
    const add = (projectId: string) => projects.add('chat', { studio: 'design', projectId, shelfProjectId: 's-' + projectId, access: 'rw' });
    for (let index = 0; index < count; index++) await add('d' + index);
    const records = await projects.list('chat');
    const mounts = records.map(record => snapshot({ name: record.projectId, shelfProjectId: record.shelfProjectId!, access: record.access }));
    const chat = {
      id: 'chat', threadId: 's1', messages: [], artifacts: [],
      remote: { session: { seq: 1, instructionsVersion: PILOT_INSTRUCTIONS_VERSION, mounts: records } },
    } as unknown as SuperAgentChat;
    const deleted: unknown[] = [];
    let reads = 0;
    const client = {
      async getSession() { reads++; return { sessionId: 's1', state: 'idle', queuedInput: false, mounts: [...mounts] }; },
      async mountProject(_id: string, input: PilotProjectMountInput) {
        if (mounts.length >= 8) throw Object.assign(new Error('Full'), { code: 'invalid_request' });
        mounts.push(snapshot(input));
        return mounts.at(-1)!;
      },
      async unmountProject(id: string, input: { name: string }) {
        deleted.push({ id, ...input });
        const [removed] = mounts.splice(mounts.findIndex(item => item.name === input.name), 1);
        return { unmountedPath: removed.mountPath, committed: false };
      },
    };
    const sessions = createPilotSessions({ workspaceDir: '/unused', projects, persist: async () => {}, log() {},
      client: () => client as unknown as PilotSessionsClient });
    return { sessions, turn: { chat }, mounts, client, deleted, add, reads: () => reads };
  }

  it('preserves all eight user slots across turns in either project/attachment order', async t => {
    setGameShelfForTesting({ async getProjectByScope() {
      return { scopePath, projectId: reference.shelfProjectId, revision: '1' };
    } } as unknown as ShelfClient);
    t.after(() => setGameShelfForTesting(undefined));
    for (const attachmentFirst of [false, true]) {
      const { sessions, turn, mounts, client, deleted, add } = await setup();
      mounts.push(snapshot(reference));
      await add('seventh');
      if (attachmentFirst) {
        mounts.push(snapshot({ name: '_attachments', shelfProjectId: 'uploads', access: 'ro' }));
        turn.chat.remote!.session!.mounts!.push({ projectId: '_attachments', shelfProjectId: 'uploads', access: 'ro' });
      } else await client.mountProject('s1', { name: 'seventh', shelfProjectId: 's-seventh', access: 'rw' });
      const session = await sessions.ensureSession(turn);
      if (!attachmentFirst) await sessions.mountAttachments(turn, session, 'uploads');
      assert.equal(session.fresh, false);
      assert.deepEqual(deleted, [{ id: 's1', name, access: 'ro', commitBeforeUnmount: false }]);
      assert.deepEqual(mounts.map(item => item.name).sort(), ['_attachments', 'd0', 'd1', 'd2', 'd3', 'd4', 'd5', 'seventh']);
    }
  });

  it('reclaims a numeric-only pinned runner and rejects ambiguous or unsafe versions before cleanup', async t => {
    let lookups = 0;
    setGameShelfForTesting({ async getProjectByScope() {
      lookups++;
      return { scopePath, projectId: reference.shelfProjectId, revision: '1' };
    } } as unknown as ShelfClient);
    t.after(() => setGameShelfForTesting(undefined));
    for (const [version, expected] of [
      [{ mountedRevision: 1 }, 1], [{ revision: '1' }, 1], [{ revision: '1', mountedRevision: 1 }, 1],
      [{ revision: '1', mountedRevision: 2 }, 0], [{ revision: '01', mountedRevision: 1 }, 0],
      [{ revision: '9007199254740992' }, 0], [{ mountedRevision: Number.MAX_SAFE_INTEGER + 1 }, 0],
      [{ mountedRevision: 0 }, 0], [{ mountedRevision: 1.5 }, 0], [{}, 0],
    ] as const) {
      const { sessions, turn, mounts, deleted } = await setup();
      mounts.push(snapshot({ ...reference, revision: undefined, ...version }));
      const before = lookups;
      await sessions.ensureSession(turn);
      assert.equal(deleted.length, expected, JSON.stringify(version));
      assert.equal(lookups - before, expected, JSON.stringify(version));
    }
  });

  it('adds no requests for ordinary sessions or a reusable runner with spare slots', async t => {
    let lookups = 0;
    setGameShelfForTesting({ async getProjectByScope() { lookups++; return null; } } as unknown as ShelfClient);
    t.after(() => setGameShelfForTesting(undefined));
    for (const count of [5, 8]) {
      const { sessions, turn, mounts, reads, deleted } = await setup(count);
      if (count === 5) mounts.push(snapshot(reference));
      assert.equal((await sessions.ensureSession(turn)).fresh, false);
      assert.equal(reads(), 1);
      assert.deepEqual(deleted, []);
    }
    assert.equal(lookups, 0);
  });

  it('keeps running or changed sessions, user bindings and unverified references intact', async t => {
    t.after(() => setGameShelfForTesting(undefined));
    for (const condition of ['running', 'waiting', 'queued', 'resumed', 'user', 'scope', 'revision', 'changed', 'busy', 'unavailable']) {
      const { sessions, turn, mounts, client, deleted } = await setup();
      mounts.push(snapshot(reference));
      if (condition === 'user') turn.chat.remote!.session!.mounts!.push({
        projectId: name, shelfProjectId: reference.shelfProjectId, access: 'ro',
      });
      if (condition === 'resumed') turn.chat.remote!.activeInput = { sessionId: 's1', requestId: 'active', startedAt: 1 };
      let checking = false;
      setGameShelfForTesting({ async getProjectByScope() {
        checking = true;
        if (condition === 'unavailable') throw new Error('Shelf unavailable');
        if (condition === 'changed') mounts.at(-1)!.shelfProjectId = 'other-project';
        return { scopePath: condition === 'scope' ? 'other' : scopePath, projectId: reference.shelfProjectId,
          revision: condition === 'revision' ? '2' : '1' };
      } } as unknown as ShelfClient);
      const read = client.getSession;
      client.getSession = async () => ({
        ...await read(), queuedInput: condition === 'queued',
        state: condition === 'busy' && checking ? 'running' : ['running', 'waiting'].includes(condition) ? condition : 'idle',
      });
      assert.equal((await sessions.ensureSession(turn)).fresh, false);
      assert.deepEqual(deleted, [], condition);
      assert.equal(turn.chat.threadId, 's1');
    }
  });

  it('continues with the original session when Pilot refuses cleanup and the requested mount still fits', async t => {
    setGameShelfForTesting({ async getProjectByScope() {
      return { scopePath, projectId: reference.shelfProjectId, revision: '1' };
    } } as unknown as ShelfClient);
    t.after(() => setGameShelfForTesting(undefined));
    const { sessions, turn, mounts, client, add } = await setup();
    mounts.push(snapshot(reference));
    let attempts = 0;
    client.unmountProject = async () => { attempts++; throw Object.assign(new Error('Missing'), { code: 'not_found' }); };
    await add('seventh');
    assert.equal((await sessions.ensureSession(turn)).fresh, false);
    assert.equal(attempts, 1);
    assert.equal(mounts.at(-1)?.name, 'seventh');
  });
});
