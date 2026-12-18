import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Duplex, Readable } from 'node:stream';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  GAME_LOGIC_RUNTIME_DISABLED_CODE,
  GameError,
  GameProjects,
  GameRuntime,
  IN_PROCESS_GAME_VM_DISABLED_MESSAGE,
  attachGameRooms,
  dispatchGameTool,
  gameHttp,
  gameProjectsFor,
  isInProcessGameVmRuntimeEnabled,
  starterLogic,
} from '../game-projects.ts';
import { Phase1Service } from '../phase1.ts';
import { runtimeEnv } from '../shared/runtime-env.ts';
import { WorkspaceStore } from '../workspace.ts';

const repoRoot = fileURLToPath(new URL('../', import.meta.url));
const wsKey = Buffer.from('sec-test-wsnonce').toString('base64');
const motionApiGamesBase = ['/', 'motion-api', '/games'].join('');

const SENTINEL_KEY = '__OPENGAME_SEC_VM_SENTINEL__';

/**
 * Valid ESM logic module that attempts to trigger side effects / throw a marker string
 * if executed by Node's `vm` module. Under default fail-closed settings, none of this
 * code may ever be evaluated.
 */
const SENTINEL_LOGIC = [
  'export const meta = { minPlayers: 1, maxPlayers: 2, tickRate: 20 };',
  '(() => {',
  '  try {',
  '    const e = new Error("SENTINEL_MARKER_MUST_NOT_RUN");',
  `    if (typeof globalThis === "object") globalThis.${SENTINEL_KEY} = "executed";`,
  '    throw e;',
  '  } catch {',
  '    throw new Error("SENTINEL_MARKER_MUST_NOT_RUN");',
  '  }',
  '})();',
  'export function setup() { return { score: 0 }; }',
  'export function validateAction() { return true; }',
  'export function applyAction(state) { return state; }',
  'export function isGameOver() { return { over: false }; }',
  'export function viewFor(state) { return state; }',
  'export function referenceRoute() { return []; }',
].join('\n');

const THROWING_LOGIC = [
  'export const meta = { minPlayers: 1, maxPlayers: 1, tickRate: 20 };',
  'export function setup() { return { score: 0 }; }',
  'export function validateAction() { return true; }',
  'export function applyAction() { throw new Error("INTERNAL_HOST_MARKER_LEAK_CHECK"); }',
  'export function isGameOver() { return { over: false }; }',
  'export function viewFor(state) { return state; }',
  'export function referenceRoute() { return [{ fromTick: 1, toTick: 1, action: { type: "tap" } }]; }',
].join('\n');

function assertDisabledError(error: unknown): boolean {
  assert.ok(error instanceof GameError, `Expected GameError, got ${String(error)}`);
  assert.equal(error.status, 503);
  assert.equal(error.code, GAME_LOGIC_RUNTIME_DISABLED_CODE);
  assert.equal(error.applied, false);
  assert.equal(error.message, IN_PROCESS_GAME_VM_DISABLED_MESSAGE);
  return true;
}

class CaptureSocket extends Duplex {
  output = Buffer.alloc(0);
  override _read() {}
  override _write(chunk: Buffer | string, _encoding: BufferEncoding, callback: (error?: Error | null) => void) {
    this.output = Buffer.concat([this.output, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
    callback();
  }
}

async function callGameHttpJson(
  workspace: string,
  method: string,
  pathname: string,
  body: Record<string, unknown>,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const req = Object.assign(Readable.from([]), {
    method,
    headers: { 'content-type': 'application/json' },
  }) as unknown as IncomingMessage;
  let status = 0;
  let rawBody = '';
  const res = {
    writeHead(code: number) {
      status = code;
      return this;
    },
    end(chunk?: string | Buffer) {
      if (chunk !== undefined) rawBody += String(chunk);
      return this;
    },
  } as unknown as ServerResponse;
  const handled = await gameHttp(
    req,
    res,
    new URL(pathname, 'http://127.0.0.1'),
    workspace,
    async () => body,
    repoRoot,
  );
  assert.equal(handled, true);
  return { status, body: JSON.parse(rawBody) as Record<string, unknown> };
}

async function withWorkspace(
  t: test.TestContext,
  run: (ctx: { dir: string; service: GameProjects; phase1: Phase1Service }) => Promise<void>,
) {
  const dir = await mkdtemp(path.join(tmpdir(), 'opengame-sec-vm-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const service = gameProjectsFor(dir, repoRoot);
  const store = new WorkspaceStore(dir);
  const phase1 = new Phase1Service(store, repoRoot, {
    origin: () => 'http://127.0.0.1:4173',
    nativeUrl: () => undefined,
    openProject: async () => {},
    mutation: task => task(),
    cancel: async (_pid, jobId) => ({ id: jobId, state: 'cancelled' }),
  });
  await run({ dir, service, phase1 });
}

test('in-process GameRuntime is disabled by default and every entry point fails closed without running logic.js', async t => {
  const prevFlag = runtimeEnv.raw('allowUnsafeInProcessVmRuntime');
  const prevMode = runtimeEnv.raw('deploymentMode');
  runtimeEnv.set('allowUnsafeInProcessVmRuntime', undefined);
  runtimeEnv.set('deploymentMode', undefined);
  delete (globalThis as Record<string, unknown>)[SENTINEL_KEY];
  t.after(() => {
    runtimeEnv.set('allowUnsafeInProcessVmRuntime', prevFlag);
    runtimeEnv.set('deploymentMode', prevMode);
    delete (globalThis as Record<string, unknown>)[SENTINEL_KEY];
  });

  assert.equal(isInProcessGameVmRuntimeEnabled(), false);

  // 1. Direct GameRuntime constructor
  assert.throws(() => new GameRuntime(SENTINEL_LOGIC, 'direct'), assertDisabledError);
  assert.equal((globalThis as Record<string, unknown>)[SENTINEL_KEY], undefined);

  await withWorkspace(t, async ({ dir, service, phase1 }) => {
    // Create a solo game with active logic.js and a multiplayer game with sentinel logic.js.
    const solo = await service.create({ prompt: 'Solo logic test', multiplayer: false });
    await service.write(solo.game.id, [
      { path: 'index.html', content: '<!doctype html><script type="module">import { meta } from "./logic.js"; console.log(meta);</script>' },
      { path: 'logic.js', content: SENTINEL_LOGIC },
    ]);

    const multi = await service.create({ prompt: 'Multiplayer logic test', multiplayer: true });
    await service.write(multi.game.id, [
      { path: 'logic.js', content: SENTINEL_LOGIC },
    ]);

    // 2. Direct service.simulate()
    await assert.rejects(service.simulate(solo.game.id, { players: 1, scripts: 'idle', maxTicks: 10 }), assertDisabledError);

    // 3. Direct service.validate() and service.publish() on games with active logic.js
    await assert.rejects(service.validate(solo.game.id), assertDisabledError);
    await assert.rejects(service.validate(multi.game.id), assertDisabledError);
    await assert.rejects(service.publish(solo.game.id), assertDisabledError);
    await assert.rejects(service.publish(multi.game.id), assertDisabledError);

    // Even if content.validate is bypassed/stubbed, multiplayer publish still fails closed before executing logic.js.
    const stubbedContent = {
      validate: async () => ({
        id: multi.game.id,
        passed: true,
        hasLogicModule: true,
        diagnostics: [],
        warnings: [],
        assetSummary: { totalFiles: 0, totalBytes: 0, imageCount: 0, audioCount: 0, modelCount: 0, fontCount: 0, scriptCount: 0 },
      }),
      read: service.read.bind(service),
    };
    await assert.rejects(service.publish(multi.game.id, stubbedContent as unknown as GameProjects), assertDisabledError);

    // 4. Solo game WITHOUT logic.js still validates cleanly (static checks only, never touches GameRuntime).
    const staticSolo = await service.create({ prompt: 'Pure client solo game', multiplayer: false });
    await service.write(staticSolo.game.id, [
      { path: 'index.html', content: '<!doctype html><canvas id="game"></canvas><script type="module" src="./main.js"></script>' },
      { path: 'main.js', content: 'export const ready = true;' },
    ]);
    const staticValidation = await service.validate(staticSolo.game.id);
    assert.equal(staticValidation.passed, true, JSON.stringify(staticValidation.diagnostics));

    // 5. HTTP POST /motion-api/games/:id/simulate via gameHttp returns 503 with structured code and no leak.
    const simRes = await callGameHttpJson(
      dir,
      'POST',
      `${motionApiGamesBase}/${solo.game.id}/simulate`,
      { players: 1, scripts: 'idle', maxTicks: 5 },
    );
    assert.equal(simRes.status, 503);
    assert.equal(simRes.body.code, GAME_LOGIC_RUNTIME_DISABLED_CODE);
    assert.equal(simRes.body.error, IN_PROCESS_GAME_VM_DISABLED_MESSAGE);
    assert.doesNotMatch(JSON.stringify(simRes.body), /SENTINEL_MARKER_MUST_NOT_RUN/);

    // 6. MCP dispatchGameTool (openmotion_game_simulate, openmotion_game_validate, openmotion_game_publish)
    await assert.rejects(
      dispatchGameTool('openmotion_game_simulate', { id: solo.game.id, players: 1, scripts: 'idle', maxTicks: 5 }, dir, repoRoot),
      assertDisabledError,
    );
    await assert.rejects(
      dispatchGameTool('openmotion_game_validate', { id: solo.game.id }, dir, repoRoot),
      assertDisabledError,
    );
    await assert.rejects(
      dispatchGameTool('openmotion_game_publish', { id: multi.game.id }, dir, repoRoot),
      assertDisabledError,
    );

    // 7. Kernel opendesign_verify (verifier="simulate" and verifier="validate")
    await assert.rejects(
      phase1.callKernel('opendesign_verify', { studio: 'game', projectId: solo.game.id, verifier: 'simulate', maxTicks: 5 }),
      (error: unknown) => {
        assertDisabledError(error);
        assert.notEqual((error as { retrySafe?: unknown }).retrySafe, true);
        return true;
      },
    );
    await assert.rejects(
      phase1.callKernel('opendesign_verify', { studio: 'game', projectId: solo.game.id, verifier: 'validate' }),
      assertDisabledError,
    );

    // 8. Multiplayer WebSocket room upgrade via attachGameRooms returns 503 and never executes logic.js.
    const wsHost = new EventEmitter() as unknown as Server;
    const closeRooms = attachGameRooms(wsHost, dir);
    t.after(() => closeRooms());
    const socket = new CaptureSocket();
    wsHost.emit(
      'upgrade',
      {
        method: 'GET',
        url: `${motionApiGamesBase}/${multi.game.id}/rooms/room-1`,
        headers: {
          host: 'localhost',
          origin: 'null',
          upgrade: 'websocket',
          'sec-websocket-key': wsKey,
          'sec-websocket-version': '13',
        },
      },
      socket,
      Buffer.alloc(0),
    );
    await new Promise(resolve => setImmediate(resolve));
    const responseText = socket.output.toString('utf8');
    assert.match(responseText, /^HTTP\/1\.1 503 Service Unavailable\r\n/);
    assert.match(responseText, new RegExp(IN_PROCESS_GAME_VM_DISABLED_MESSAGE));
    assert.doesNotMatch(responseText, /SENTINEL_MARKER_MUST_NOT_RUN/);

    assert.equal((globalThis as Record<string, unknown>)[SENTINEL_KEY], undefined);
  });
});

test('cloud and hybrid deployment modes refuse in-process GameRuntime even when APP_ALLOW_UNSAFE_IN_PROCESS_VM_RUNTIME is set', async t => {
  const prevFlag = runtimeEnv.raw('allowUnsafeInProcessVmRuntime');
  const prevMode = runtimeEnv.raw('deploymentMode');
  runtimeEnv.set('allowUnsafeInProcessVmRuntime', 'true');
  t.after(() => {
    runtimeEnv.set('allowUnsafeInProcessVmRuntime', prevFlag);
    runtimeEnv.set('deploymentMode', prevMode);
  });

  for (const mode of ['cloud', 'hybrid'] as const) {
    runtimeEnv.set('deploymentMode', mode);
    assert.equal(isInProcessGameVmRuntimeEnabled(), false);
    assert.throws(() => new GameRuntime(starterLogic, `${mode}-blocked`), assertDisabledError);
  }
});

test('opted-in local simulate and validate do not leak raw thrown error messages in HTTP 400 responses', async t => {
  const prevFlag = runtimeEnv.raw('allowUnsafeInProcessVmRuntime');
  const prevMode = runtimeEnv.raw('deploymentMode');
  runtimeEnv.set('deploymentMode', 'local');
  runtimeEnv.set('allowUnsafeInProcessVmRuntime', 'true');
  t.after(() => {
    runtimeEnv.set('allowUnsafeInProcessVmRuntime', prevFlag);
    runtimeEnv.set('deploymentMode', prevMode);
  });

  assert.equal(isInProcessGameVmRuntimeEnabled(), true);

  await withWorkspace(t, async ({ dir, service }) => {
    const created = await service.create({ prompt: 'Error leak check', multiplayer: false });
    await service.write(created.game.id, [
      { path: 'index.html', content: '<!doctype html><script type="module">import { meta } from "./logic.js"; console.log(meta);</script>' },
      { path: 'logic.js', content: THROWING_LOGIC },
    ]);

    const validation = await service.validate(created.game.id);
    assert.equal(validation.passed, false);
    assert.doesNotMatch(JSON.stringify(validation.diagnostics), /INTERNAL_HOST_MARKER_LEAK_CHECK/);

    const simRes = await callGameHttpJson(
      dir,
      'POST',
      `${motionApiGamesBase}/${created.game.id}/simulate`,
      { players: 1, scripts: 'reference', maxTicks: 5 },
    );
    assert.equal(simRes.status, 400);
    assert.equal(simRes.body.code, 'GAME_LOGIC_RUNTIME_ERROR');
    assert.equal(simRes.body.error, 'logic.js simulation failed');
    assert.doesNotMatch(JSON.stringify(simRes.body), /INTERNAL_HOST_MARKER_LEAK_CHECK/);
  });
});
