import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Duplex, Readable } from 'node:stream';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  GameError,
  GameProjects,
  GameRuntime,
  attachGameRooms,
  dispatchGameTool,
  gameHttp,
  gameProjectsFor,
  starterLogic,
} from '../game-projects.ts';
import { classifyUnexpectedGameHttpError } from '../gateway/game-vm-runtime.ts';
import { Phase1Service } from '../phase1.ts';
import { packageQuickJsSandbox } from '../scripts/package.ts';
import { runtimeEnv } from '../shared/runtime-env.ts';
import { WorkspaceStore } from '../workspace.ts';

const repoRoot = fileURLToPath(new URL('../', import.meta.url));
const wsKey = Buffer.from('sec-wasm-wsnonce').toString('base64');
const motionApiGamesBase = ['/', 'motion-api', '/games'].join('');

const WORKING_LOGIC = [
  'export const meta = { minPlayers: 1, maxPlayers: 2, tickRate: 20 };',
  'export function setup(_ctx, players) { return { players, scores: Object.fromEntries(players.map(id => [id, 0])) }; }',
  'export function validateAction(_state, _player, action) { return action?.type === "score" || action?.type === "noop"; }',
  'export function applyAction(state, player, action) { if (action?.type === "score") state.scores[player] = (state.scores[player] || 0) + 1; return state; }',
  'export function isGameOver(state) { const winners = Object.entries(state.scores).filter(([, s]) => s >= 2).map(([id]) => id); return { over: winners.length > 0, winners }; }',
  'export function viewFor(state) { return state; }',
  'export function referenceRoute() { return [{ fromTick: 1, toTick: 2, action: { type: "score" } }]; }',
].join('\n');

const HOST_SURFACE_PROBE_LOGIC = [
  'export const meta = { minPlayers: 1, maxPlayers: 1, tickRate: 20 };',
  'export function setup() {',
  '  let prepareStackTraceResult = "none";',
  '  try {',
  '    Error.prepareStackTrace = (_err, stack) => stack;',
  '    const s = new Error("probe").stack;',
  '    prepareStackTraceResult = typeof s === "string" ? "string" : typeof s;',
  '  } catch {',
  '    prepareStackTraceResult = "threw";',
  '  }',
  '  return {',
  '    hasProcess: typeof process !== "undefined",',
  '    hasRequire: typeof globalThis["req" + "uire"] !== "undefined",',
  '    hasBuffer: typeof Buffer !== "undefined",',
  '    hasFetch: typeof fetch !== "undefined",',
  '    hasWebAssembly: typeof WebAssembly !== "undefined",',
  '    hasSetTimeout: typeof setTimeout !== "undefined",',
  '    hasDate: typeof Date !== "undefined",',
  '    hasArrayBuffer: typeof ArrayBuffer !== "undefined",',
  '    hasUint8Array: typeof Uint8Array !== "undefined",',
  '    hasMathRandom: typeof Math["ran" + "dom"] !== "undefined",',
  '    prepareStackTraceResult,',
  '  };',
  '}',
  'export function validateAction() { return true; }',
  'export function applyAction(state) { return state; }',
  'export function isGameOver() { return { over: false }; }',
  'export function viewFor(state) { return state; }',
  'export function referenceRoute() { return []; }',
].join('\n');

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
  const dir = await mkdtemp(path.join(tmpdir(), 'opengame-sec-wasm-'));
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

test('QuickJS WASM GameRuntime preserves all product features in cloud mode', async t => {
  const prevMode = runtimeEnv.raw('deploymentMode');
  runtimeEnv.set('deploymentMode', 'cloud');
  t.after(() => runtimeEnv.set('deploymentMode', prevMode));

  await withWorkspace(t, async ({ dir, service, phase1 }) => {
    const solo = await service.create({ prompt: 'Cloud solo logic game', multiplayer: false });
    await service.write(solo.game.id, [
      { path: 'index.html', content: '<!doctype html><script type="module">import { meta } from "./logic.js"; console.log(meta);</script>' },
      { path: 'logic.js', content: WORKING_LOGIC },
    ]);

    // 1. validate works in cloud mode
    const validation = await service.validate(solo.game.id);
    assert.equal(validation.passed, true, JSON.stringify(validation.diagnostics));

    // 2. simulate works directly, via HTTP gameHttp, via MCP dispatchGameTool, and via kernel opendesign_verify
    const directSim = await service.simulate(solo.game.id, { players: 1, scripts: 'reference', maxTicks: 10 });
    assert.deepEqual(directSim.result, { over: true, winners: ['player-1'], tick: 2 });

    const httpSim = await callGameHttpJson(
      dir,
      'POST',
      `${motionApiGamesBase}/${solo.game.id}/simulate`,
      { players: 1, scripts: 'reference', maxTicks: 10 },
    );
    assert.equal(httpSim.status, 200);
    assert.deepEqual(httpSim.body.result, { over: true, winners: ['player-1'], tick: 2 });

    const mcpSim = await dispatchGameTool(
      'openmotion_game_simulate',
      { id: solo.game.id, players: 1, scripts: 'reference', maxTicks: 10 },
      dir,
      repoRoot,
    ) as { result: { over: boolean; winners?: string[]; tick: number } };
    assert.deepEqual(mcpSim.result, { over: true, winners: ['player-1'], tick: 2 });

    const kernelSim = await phase1.callKernel('opendesign_verify', {
      studio: 'game',
      projectId: solo.game.id,
      verifier: 'simulate',
      scripts: 'reference',
      maxTicks: 10,
    }) as { result: { over: boolean; winners?: string[]; tick: number } };
    assert.deepEqual(kernelSim.result, { over: true, winners: ['player-1'], tick: 2 });

    const kernelVal = await phase1.callKernel('opendesign_verify', {
      studio: 'game',
      projectId: solo.game.id,
      verifier: 'validate',
    }) as { passed: boolean };
    assert.equal(kernelVal.passed, true);

    // 3. multiplayer publish + WebSocket room upgrade work in cloud mode
    const multi = await service.create({ prompt: 'Cloud multiplayer game', multiplayer: true });
    await service.write(multi.game.id, [
      { path: 'logic.js', content: WORKING_LOGIC },
    ]);
    const published = await service.publish(multi.game.id);
    assert.equal(published.game.status, 'published');
    assert.equal(published.game.maxPlayers, 2);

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
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.match(socket.output.toString('utf8'), /^HTTP\/1\.1 101 Switching Protocols\r\n/);
  });
});

test('QuickJS WASM sandbox blocks sandbox escapes, host access, prototype pollution, timeouts, OOM, and stack overflow', () => {
  // 1. Host surface probe: zero Node/host globals exposed, no V8 CallSite/Error.prepareStackTrace escape.
  const probe = new GameRuntime(HOST_SURFACE_PROBE_LOGIC, 'surface-probe');
  try {
    probe.setup(['p1']);
    const view = probe.view('p1');
    assert.deepEqual(view, {
      hasProcess: false,
      hasRequire: false,
      hasBuffer: false,
      hasFetch: false,
      hasWebAssembly: false,
      hasSetTimeout: false,
      hasDate: false,
      hasArrayBuffer: false,
      hasUint8Array: false,
      hasMathRandom: false,
      prepareStackTraceResult: 'string',
    });
  } finally {
    probe.dispose();
  }

  // 2. Dynamic code generation / constructor chain escape vectors all fail cleanly.
  const escapePayloads = [
    'Function("return process")();',
    'eval("process");',
    '({}).constructor.constructor("return process")();',
    '(() => {}).constructor("return globalThis.process")();',
    '(async () => {}).constructor("return process")();',
    '(function*(){}).constructor("return process")();',
    '(async function*(){}).constructor("return process")();',
  ];
  for (const payload of escapePayloads) {
    assert.throws(
      () => new GameRuntime(`${starterLogic}\n${payload}`, 'escape-check'),
      (error: unknown) => {
        assert.ok(error instanceof GameError);
        assert.equal(error.code, 'GAME_LOGIC_RUNTIME_ERROR');
        assert.match(error.message, /Code generation from strings disallowed/);
        return true;
      },
      `Payload should be blocked: ${payload}`,
    );
  }

  // 3. Static import / require / fetch attempts cannot access Node modules.
  for (const blocked of ['import("node:fs");', 'require("node:fs");']) {
    assert.throws(
      () => new GameRuntime(`${starterLogic}\n${blocked}`, 'import-check'),
      /cannot import\/require/,
    );
  }
  assert.throws(
    () => new GameRuntime(`${starterLogic}\nfetch("http://127.0.0.1/");`, 'fetch-check'),
    (error: unknown) => error instanceof GameError && error.code === 'GAME_LOGIC_RUNTIME_ERROR',
  );

  // 4. Prototype pollution inside guest never affects host V8 or other GameRuntime instances.
  const polluter = new GameRuntime(
    `${starterLogic}\nObject.prototype.__OPENGAME_POLLUTED__ = "guest";`,
    'proto-1',
  );
  try {
    polluter.setup(['a']);
  } finally {
    polluter.dispose();
  }
  assert.equal(('__OPENGAME_POLLUTED__' in ({} as Record<string, unknown>)), false);
  const clean = new GameRuntime(
    [
      'export const meta = { minPlayers: 1, maxPlayers: 1, tickRate: 20 };',
      'export function setup() { return {}; }',
      'export function validateAction() { return true; }',
      'export function applyAction(state) { return state; }',
      'export function isGameOver() { return { over: false }; }',
      'export function viewFor() { return { polluted: "__OPENGAME_POLLUTED__" in {} }; }',
    ].join('\n'),
    'proto-2',
  );
  try {
    clean.setup(['a']);
    assert.deepEqual(clean.view('a'), { polluted: false });
  } finally {
    clean.dispose();
  }

  // 5. Infinite loop is terminated by the interrupt handler.
  assert.throws(
    () => new GameRuntime(`${starterLogic}\nwhile (true) {}`, 'infinite-loop'),
    (error: unknown) => {
      assert.ok(error instanceof GameError);
      assert.equal(error.code, 'GAME_LOGIC_RUNTIME_ERROR');
      assert.match(error.message, /timed out/i);
      return true;
    },
  );

  // 6. Memory exhaustion (JS object/string heap and disabled TypedArray/ArrayBuffer intrinsics)
  // is contained without crashing or poisoning host Node.
  for (let round = 0; round < 3; round++) {
    assert.throws(
      () => new GameRuntime(
        `${starterLogic}\nconst hog = []; for (let i = 0; i < 1000000; i++) hog.push({ i, s: "abcdefghij" + i });`,
        `oom-objects-${round}`,
      ),
      (error: unknown) => {
        assert.ok(error instanceof GameError);
        assert.equal(error.code, 'GAME_LOGIC_RUNTIME_ERROR');
        assert.match(error.message, /logic\.js runtime error|resource limit|memory limit|timed out/i);
        return true;
      },
    );
  }
  for (const memoryPayload of [
    'const hog = []; for (let i = 0; i < 64; i++) hog.push(new Uint8Array(1024 * 1024));',
    'const hog = []; for (let i = 0; i < 64; i++) hog.push(new ArrayBuffer(1024 * 1024));',
    'globalThis.__hog = []; for (let i = 0; i < 16; i++) globalThis.__hog.push(String.fromCharCode(65 + i).repeat(1024 * 1024));',
  ]) {
    assert.throws(
      () => new GameRuntime(`${starterLogic}\n${memoryPayload}`, 'oom-memory'),
      (error: unknown) => {
        assert.ok(error instanceof GameError);
        assert.equal(error.code, 'GAME_LOGIC_RUNTIME_ERROR');
        assert.match(error.message, /memory limit|logic\.js runtime error|timed out/i);
        return true;
      },
      `Memory bomb should be rejected: ${memoryPayload}`,
    );
  }

  // 7. Deep recursion is contained by the 128 KiB QuickJS stack limit without overflowing host WASM stack.
  for (let round = 0; round < 3; round++) {
    assert.throws(
      () => new GameRuntime(`${starterLogic}\nfunction boom(n) { return boom(n + 1) + 1; } boom(0);`, `stack-check-${round}`),
      (error: unknown) => {
        assert.ok(error instanceof GameError);
        assert.equal(error.code, 'GAME_LOGIC_RUNTIME_ERROR');
        assert.match(error.message, /logic\.js runtime error|resource limit|stack limit/i);
        return true;
      },
    );
  }

  // 8. Adversarial thrown values (30-level DAG bomb, hostile getter, hostile Proxy, Promise throw)
  // never trigger host V8 OOM, QuickJSUseAfterFree double-dispose, or guest code execution during error classification.
  for (const [label, throwPayload] of [
    ['30-level DAG', 'let x = { a: 1 }; for (let i = 0; i < 30; i++) x = { a: x, b: x }; throw x;'],
    ['hostile getter', 'const leak = []; throw { get code() { for (let i = 0; i < 40; i++) leak.push("A".repeat(1024 * 1024)); return "MEMORY_LIMIT"; } };'],
    ['hostile Proxy', 'throw new Proxy({}, { get() { while (true) {} } });'],
    ['thrown Promise', 'throw Promise.resolve(1);'],
  ] as const) {
    const start = Date.now();
    assert.throws(
      () => new GameRuntime(`${starterLogic}\n${throwPayload}`, `throw-${label}`),
      (error: unknown) => {
        assert.ok(error instanceof GameError, `${label} must throw GameError`);
        assert.equal(error.code, 'GAME_LOGIC_RUNTIME_ERROR');
        assert.equal(error.message, 'logic.js runtime error');
        return true;
      },
    );
    assert.ok(Date.now() - start < 500, `${label} throw must complete in O(1) without host expansion or getter execution`);
  }

  // 9. Deeply nested AST is handled iteratively without host V8 stack overflow.
  assert.throws(
    () => new GameRuntime(`${starterLogic}\nconst nested = ${'('.repeat(3000)}1${')'.repeat(3000)};`, 'deep-ast'),
    (error: unknown) => {
      assert.ok(error instanceof GameError);
      assert.equal(error.code, 'GAME_LOGIC_RUNTIME_ERROR');
      return true;
    },
  );

  // 10. Caught internal EvalError followed by a custom throw must not misclassify or leak the custom error.
  assert.throws(
    () => new GameRuntime(
      `${starterLogic}\ntry { eval("1"); } catch {} throw new Error("CUSTOM_PRIVATE_ERROR_TEXT");`,
      'caught-eval-then-throw',
    ),
    (error: unknown) => {
      assert.ok(error instanceof GameError);
      assert.equal(error.message, 'logic.js runtime error');
      assert.doesNotMatch(error.message, /CUSTOM_PRIVATE_ERROR_TEXT/);
      return true;
    },
  );

  // 11. Guest code has zero lexical access to bootstrap closure internals (__errorChannel, __ctx, __state, __seed).
  const lexicalProbe = new GameRuntime(
    [
      'export const meta = { minPlayers: 1, maxPlayers: 1, tickRate: 20 };',
      'export function setup() {',
      '  return {',
      '    hasErrorChannel: typeof __errorChannel !== "undefined",',
      '    hasSeed: typeof __seed !== "undefined",',
      '    hasCtx: typeof __ctx !== "undefined",',
      '    hasState: typeof __state !== "undefined",',
      '  };',
      '}',
      'export function validateAction() { return true; }',
      'export function applyAction(state) { return state; }',
      'export function isGameOver() { return { over: false }; }',
      'export function viewFor(state) { return state; }',
    ].join('\n'),
    'lexical-isolation',
  );
  try {
    lexicalProbe.setup(['p1']);
    assert.deepEqual(lexicalProbe.view('p1'), {
      hasErrorChannel: false,
      hasSeed: false,
      hasCtx: false,
      hasState: false,
    });
  } finally {
    lexicalProbe.dispose();
  }

  // 12. Aggregate operation budget stops multi-tick spin DoS across simulate/validate calls.
  const spinningLogic = [
    'export const meta = { minPlayers: 1, maxPlayers: 1, tickRate: 20, serverTick: true };',
    'export function setup() { return { ticks: 0 }; }',
    'export function validateAction() { return true; }',
    'export function applyAction(state) { let acc = 0; for (let i = 0; i < 120000; i++) acc += i; return { ticks: state.ticks + 1, acc }; }',
    'export function isGameOver() { return { over: false }; }',
    'export function viewFor(state) { return state; }',
  ].join('\n');
  const budgeted = new GameRuntime(spinningLogic, 'aggregate-budget', { totalBudgetMs: 150 });
  const budgetStart = Date.now();
  try {
    budgeted.setup(['p1']);
    assert.throws(
      () => {
        for (let tick = 1; tick <= 500; tick++) budgeted.tick(tick);
      },
      (error: unknown) => {
        assert.ok(error instanceof GameError);
        assert.equal(error.code, 'GAME_LOGIC_RUNTIME_ERROR');
        assert.match(error.message, /timed out/i);
        return true;
      },
    );
  } finally {
    budgeted.dispose();
  }
  assert.ok(Date.now() - budgetStart < 1000, 'Aggregate runtime budget must abort multi-tick spin promptly');

  // 12b. Legitimate large-state game near the 2 MiB state JSON bound fits cleanly inside the 8 MiB runtime budget.
  const largeStateLogic = [
    'export const meta = { minPlayers: 1, maxPlayers: 1, tickRate: 20 };',
    'export function setup() { return { chunks: Array.from({ length: 1500 }, (_, i) => "x".repeat(1000) + i), count: 0 }; }',
    'export function validateAction() { return true; }',
    'export function applyAction(state) { state.count += 1; return state; }',
    'export function isGameOver(state) { return { over: state.count >= 1, winners: state.count >= 1 ? ["p1"] : [] }; }',
    'export function viewFor(state) { return { count: state.count, chunks: state.chunks.length }; }',
  ].join('\n');
  const largeRt = new GameRuntime(largeStateLogic, 'large-state-boundary', { totalBudgetMs: 1000 });
  try {
    largeRt.setup(['p1']);
    largeRt.apply('p1', { type: 'step' });
    assert.deepEqual(largeRt.view('p1'), { count: 1, chunks: 1500 });
    assert.deepEqual(largeRt.over(), { over: true, winners: ['p1'] });
  } finally {
    largeRt.dispose();
  }

  // 13. Repeated instantiation and disposal stays healthy without leaking WASM memory.
  for (let i = 0; i < 50; i++) {
    const rt = new GameRuntime(starterLogic, `stress-${i}`);
    try {
      rt.setup(['p1', 'p2']);
      rt.tick(1);
      rt.apply('p1', { type: 'score' });
      assert.deepEqual(rt.view('p1'), { scores: { p1: 1, p2: 0 } });
    } finally {
      rt.dispose();
    }
  }
});

test('classifyUnexpectedGameHttpError preserves explicit 4xx client validation errors while redacting unexpected internal errors', () => {
  assert.deepEqual(
    classifyUnexpectedGameHttpError(Object.assign(new Error('Invalid remix skin'), { status: 400 })),
    { status: 400, message: 'Invalid remix skin' },
  );
  assert.deepEqual(
    classifyUnexpectedGameHttpError(Object.assign(new Error('Conflict'), { status: 409 })),
    { status: 409, message: 'Conflict' },
  );
  assert.deepEqual(
    classifyUnexpectedGameHttpError(Object.assign(new Error('Payload too large'), { status: 413 })),
    { status: 413, message: 'Payload too large' },
  );
  assert.deepEqual(
    classifyUnexpectedGameHttpError(new URIError('URI malformed')),
    { status: 400, message: 'Invalid URL encoding' },
  );
  assert.deepEqual(
    classifyUnexpectedGameHttpError(Object.assign(new Error('/etc/passwd missing'), { code: 'ENOENT' })),
    { status: 404, message: 'Game resource not found' },
  );
  assert.deepEqual(
    classifyUnexpectedGameHttpError(new SyntaxError('Unexpected token x in JSON')),
    { status: 400, message: 'Invalid JSON request body' },
  );
  const internal = classifyUnexpectedGameHttpError(new Error('ECONNREFUSED postgres://internal-host:5432'));
  assert.deepEqual(internal, { status: 500, message: 'Internal game service error' });
});

test('guest runtime errors never leak raw thrown strings in HTTP 400 simulate or validate responses', async t => {
  const throwingLogic = [
    'export const meta = { minPlayers: 1, maxPlayers: 1, tickRate: 20 };',
    'export function setup() { return { score: 0 }; }',
    'export function validateAction() { return true; }',
    'export function applyAction() { throw new Error("ARBITRARY_SECRET_MARKER_MUST_NOT_LEAK"); }',
    'export function isGameOver() { return { over: false }; }',
    'export function viewFor(state) { return state; }',
    'export function referenceRoute() { return [{ fromTick: 1, toTick: 1, action: { type: "tap" } }]; }',
  ].join('\n');

  await withWorkspace(t, async ({ dir, service }) => {
    const created = await service.create({ prompt: 'Error leak check', multiplayer: false });
    await service.write(created.game.id, [
      { path: 'index.html', content: '<!doctype html><script type="module">import { meta } from "./logic.js"; console.log(meta);</script>' },
      { path: 'logic.js', content: throwingLogic },
    ]);

    const validation = await service.validate(created.game.id);
    assert.equal(validation.passed, false);
    assert.doesNotMatch(JSON.stringify(validation.diagnostics), /ARBITRARY_SECRET_MARKER_MUST_NOT_LEAK/);

    const simRes = await callGameHttpJson(
      dir,
      'POST',
      `${motionApiGamesBase}/${created.game.id}/simulate`,
      { players: 1, scripts: 'reference', maxTicks: 5 },
    );
    assert.equal(simRes.status, 400);
    assert.equal(simRes.body.code, 'GAME_LOGIC_RUNTIME_ERROR');
    assert.doesNotMatch(JSON.stringify(simRes.body), /ARBITRARY_SECRET_MARKER_MUST_NOT_LEAK/);
  });
});

test('packaged QuickJS sandbox runs GameRuntime without node_modules', async t => {
  const extracted = await mkdtemp(path.join(tmpdir(), 'opengame-qjs-package-'));
  t.after(() => rm(extracted, { recursive: true, force: true }));
  await mkdir(path.join(extracted, 'gateway'), { recursive: true });
  await mkdir(path.join(extracted, 'shared', 'vendor'), { recursive: true });

  for (const { name, data } of await packageQuickJsSandbox()) {
    await writeFile(path.join(extracted, name), data);
  }
  await copyFile(path.join(repoRoot, 'gateway/game-vm-runtime.ts'), path.join(extracted, 'gateway/game-vm-runtime.ts'));
  await copyFile(path.join(repoRoot, 'shared/game-error.ts'), path.join(extracted, 'shared/game-error.ts'));
  await copyFile(path.join(repoRoot, 'shared/vendor/acorn.mjs'), path.join(extracted, 'shared/vendor/acorn.mjs'));

  const script = `
    const { GameRuntime } = await import('./gateway/game-vm-runtime.ts');
    const rt = new GameRuntime(${JSON.stringify(WORKING_LOGIC)}, 'packaged');
    try {
      rt.setup(['p1']);
      rt.tick(1);
      rt.apply('p1', { type: 'score' });
      rt.tick(2);
      rt.apply('p1', { type: 'score' });
      const over = rt.over();
      if (!over.over || over.winners?.[0] !== 'p1') throw new Error('Unexpected over: ' + JSON.stringify(over));
    } finally {
      rt.dispose();
    }
  `;
  const result = spawnSync(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e', script], {
    cwd: extracted,
    encoding: 'utf8',
    timeout: 30_000,
  });
  assert.equal(result.status, 0, result.stderr || result.error?.message);
});
