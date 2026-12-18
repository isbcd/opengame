import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { QuickJSContext, QuickJSHandle, QuickJSRuntime, QuickJSWASMModule } from 'quickjs-emscripten-core';
import { GameError } from '../shared/game-error.ts';
// Vendored so packaged builds, which ship without node_modules, can still parse game logic.
import { parse as parseModule } from '../shared/vendor/acorn.mjs';

/** Required named ESM exports for deterministic server-side game logic modules. */
const REQUIRED_LOGIC_EXPORTS = ['meta', 'setup', 'validateAction', 'applyAction', 'isGameOver', 'viewFor'] as const;

const SANDBOX_MEMORY_LIMIT_BYTES = 8 * 1024 * 1024;
const SANDBOX_BINARY_BUFFER_LIMIT_BYTES = 4 * 1024 * 1024;
// Keep QuickJS stack cap well below Node's WebAssembly host stack so deep recursion
// is always caught cleanly inside QuickJS without overflowing the WASM call stack.
const SANDBOX_STACK_LIMIT_BYTES = 128 * 1024;
const SANDBOX_INIT_TIMEOUT_MS = 200;
const SANDBOX_CALL_TIMEOUT_MS = 100;

const CONTRACT_ERROR_MESSAGES: Readonly<Record<string, string>> = {
  INVALID_FUNCTIONS: 'Invalid logic functions',
  SETUP_SYNC: 'setup must return synchronous state',
  VALIDATE_BOOL: 'validateAction must return boolean',
  APPLY_SYNC: 'applyAction must return synchronous state',
  VIEW_SYNC: 'viewFor must return synchronous JSON',
  NO_REF_ROUTE: 'logic.js does not export referenceRoute(playerIndex)',
};

const bundledSandboxUrl = new URL('./quickjs-sandbox.mjs', import.meta.url);
const bundledWasmUrl = new URL('./quickjs-sandbox.wasm', import.meta.url);

async function initQuickJsModule(): Promise<QuickJSWASMModule> {
  if (existsSync(bundledSandboxUrl) && existsSync(bundledWasmUrl)) {
    const mod = await import(bundledSandboxUrl.href);
    const loader = mod.loadQuickJsWasm ?? mod.default?.loadQuickJsWasm;
    if (typeof loader !== 'function') throw new Error('Invalid bundled QuickJS sandbox module');
    return loader(fileURLToPath(bundledWasmUrl));
  }
  const { loadQuickJsWasm } = await import('./quickjs-sandbox-entry.ts');
  return loadQuickJsWasm();
}

let cachedQuickJs: QuickJSWASMModule | null = null;
try {
  cachedQuickJs = await initQuickJsModule();
} catch {
  // Packaged server import tests may load server.ts without node_modules or pre-bundled WASM.
  // GameRuntime fails closed if invoked without a loaded WebAssembly sandbox.
  cachedQuickJs = null;
}

type DisposalBox = {
  disposed: boolean;
  handles: QuickJSHandle[];
  context: QuickJSContext;
  runtime: QuickJSRuntime;
};

function disposeBox(box: DisposalBox): void {
  if (box.disposed) return;
  box.disposed = true;
  // fail-open: best-effort QuickJS teardown cleanup when runtime may already be disposed
  try { box.runtime.removeInterruptHandler(); } catch { /* fail-open: best-effort cleanup */ }
  // Lift memory limit before teardown so QuickJS GC can cleanly free cyclic objects after an OOM.
  try { box.runtime.setMemoryLimit(-1); } catch { /* fail-open: best-effort cleanup */ }
  for (const handle of box.handles) {
    try { handle.dispose(); } catch { /* ignore already-disposed handles */ }
  }
  box.handles.length = 0;
  try { box.context.dispose(); } catch { /* ignore */ }
  try { box.runtime.dispose(); } catch { /* ignore */ }
}

const runtimeFinalizer = new FinalizationRegistry<DisposalBox>(box => {
  disposeBox(box);
});

/**
 * Maps an unexpected error in `gameHttp` without leaking raw internal messages or filesystem paths.
 * Known domain errors (status + message + code) are returned as-is by the caller.
 */
export function classifyUnexpectedGameHttpError(error: unknown): { status: number; message: string } {
  if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
    return { status: 404, message: 'Game resource not found' };
  }
  if (error instanceof SyntaxError) {
    return { status: 400, message: 'Invalid JSON request body' };
  }
  return { status: 500, message: 'Internal game service error' };
}

function classifySandboxError(
  runtime: QuickJSRuntime,
  context: QuickJSContext,
  errorHandle: QuickJSHandle,
  timedOut: boolean,
): GameError {
  if (timedOut) {
    errorHandle.dispose();
    return new GameError('Game logic execution timed out', 400, 'GAME_LOGIC_RUNTIME_ERROR', false);
  }
  let dumped: unknown;
  try {
    // Temporarily lift memory limit so dumping an OOM error handle never allocates into a full heap.
    runtime.setMemoryLimit(-1);
    dumped = context.dump(errorHandle);
  } catch {
    return new GameError('Game logic exceeded memory limit', 400, 'GAME_LOGIC_RUNTIME_ERROR', false);
  } finally {
    errorHandle.dispose();
    // fail-open: restore memory cap when runtime stays alive; ignore if already torn down
    try { runtime.setMemoryLimit(SANDBOX_MEMORY_LIMIT_BYTES); } catch { /* fail-open: best-effort restore */ }
  }
  const code = typeof (dumped as { code?: unknown })?.code === 'string'
    ? (dumped as { code: string }).code
    : '';
  if (code && Object.hasOwn(CONTRACT_ERROR_MESSAGES, code)) {
    return new GameError(CONTRACT_ERROR_MESSAGES[code], 400, 'GAME_LOGIC_RUNTIME_ERROR', false);
  }
  if (code === 'CODE_GEN_DISALLOWED') {
    return new GameError('Code generation from strings disallowed for this context', 400, 'GAME_LOGIC_RUNTIME_ERROR', false);
  }
  if (code === 'MEMORY_LIMIT') {
    return new GameError('Game logic exceeded memory limit', 400, 'GAME_LOGIC_RUNTIME_ERROR', false);
  }
  const name = typeof (dumped as { name?: unknown })?.name === 'string'
    ? (dumped as { name: string }).name
    : '';
  if (name === 'InternalError') {
    return new GameError('Game logic exceeded resource limit', 400, 'GAME_LOGIC_RUNTIME_ERROR', false);
  }
  return new GameError('logic.js runtime error', 400, 'GAME_LOGIC_RUNTIME_ERROR', false);
}

type SandboxApiHandles = {
  api: QuickJSHandle;
  metaJson: QuickJSHandle;
  setup: QuickJSHandle;
  tick: QuickJSHandle;
  membership: QuickJSHandle;
  apply: QuickJSHandle;
  view: QuickJSHandle;
  referenceRoute: QuickJSHandle;
  summary: QuickJSHandle;
  over: QuickJSHandle;
};

/**
 * Deterministic game logic sandbox backed by an isolated QuickJS WebAssembly runtime.
 * Runs in separate WASM linear memory with strict memory, stack, and CPU timeout caps,
 * zero host Node/V8 bindings, and no module loader.
 */
export class GameRuntime {
  private readonly box: DisposalBox;
  private readonly api: SandboxApiHandles;
  private readonly optionalExports: Set<string>;
  meta: { minPlayers: number; maxPlayers: number; tickRate: number; simulationScope?: string };

  constructor(source: string, seed: string) {
    if (!cachedQuickJs) {
      throw new GameError('Game logic sandbox runtime is unavailable', 503, 'GAME_LOGIC_RUNTIME_ERROR', false);
    }
    const ast = parseModule(source, { ecmaVersion: 'latest', sourceType: 'module' });
    const inspect = (node: any): void => {
      if (!node || typeof node !== 'object') return;
      const member = node.type === 'MemberExpression' && node.object?.type === 'Identifier';
      const property = node.computed ? node.property?.value : node.property?.name;
      if (node.type === 'ImportDeclaration' || node.type === 'ImportExpression' || node.type === 'Identifier' && node.name === 'require' || member && (node.object.name === 'Math' && property === 'random' || node.object.name === 'Date' && property === 'now')) {
        throw new GameError('logic.js cannot import/require, Math.random or Date.now (use ctx.random() and ctx.now instead)', 400, 'GAME_LOGIC_RUNTIME_ERROR', false);
      }
      for (const value of Object.values(node)) {
        if (Array.isArray(value)) value.forEach(inspect);
        else if (value && typeof value === 'object') inspect(value);
      }
    };
    inspect(ast);
    const replacements: { start: number; end: number; text: string }[] = [];
    const exports: string[] = [];
    for (const node of ast.body as any[]) {
      if (node.type === 'ExportNamedDeclaration') {
        if (node.source) throw new GameError('Re-exports are unavailable in logic.js; define named exports directly', 400, 'GAME_LOGIC_RUNTIME_ERROR', false);
        if (node.declaration) {
          const decl = node.declaration;
          exports.push(...(decl.id ? [decl.id.name] : decl.declarations.map((d: any) => d.id.name)));
          replacements.push({ start: node.start, end: decl.start, text: '' });
        } else {
          exports.push(...node.specifiers.map((s: any) => s.exported.name));
          replacements.push({
            start: node.start,
            end: node.end,
            text: node.specifiers
              .map((s: any) => `const ${s.exported.name} = ${s.local.name};`)
              .filter((_: string, i: number) => node.specifiers[i].exported.name !== node.specifiers[i].local.name)
              .join('\n'),
          });
        }
      } else if (node.type === 'ExportAllDeclaration') {
        throw new GameError('Re-exports are unavailable in logic.js; define named exports directly', 400, 'GAME_LOGIC_RUNTIME_ERROR', false);
      } else if (node.type === 'ExportDefaultDeclaration') {
        throw new GameError(`logic.js cannot use export default; remove it and use named exports only (required: ${REQUIRED_LOGIC_EXPORTS.join(', ')})`, 400, 'GAME_LOGIC_RUNTIME_ERROR', false);
      } else if (node.type === 'ImportDeclaration') {
        throw new GameError('logic.js cannot import/require, Math.random or Date.now (use ctx.random() and ctx.now instead)', 400, 'GAME_LOGIC_RUNTIME_ERROR', false);
      }
    }
    this.optionalExports = new Set(exports);
    const missingExports = REQUIRED_LOGIC_EXPORTS.filter(name => !exports.includes(name));
    if (missingExports.length > 0) {
      throw new GameError(
        `Missing logic export${missingExports.length > 1 ? 's' : ''}: ${missingExports.join(', ')} (required named exports: ${REQUIRED_LOGIC_EXPORTS.join(', ')})`,
        400,
        'GAME_LOGIC_RUNTIME_ERROR',
        false,
      );
    }
    for (const replacement of replacements.sort((a, b) => b.start - a.start)) {
      source = source.slice(0, replacement.start) + replacement.text + source.slice(replacement.end);
    }

    const runtime = cachedQuickJs.newRuntime();
    runtime.setMemoryLimit(SANDBOX_MEMORY_LIMIT_BYTES);
    runtime.setMaxStackSize(SANDBOX_STACK_LIMIT_BYTES);
    const context = runtime.newContext();
    const box: DisposalBox = { disposed: false, handles: [], context, runtime };
    this.box = box;

    const hash = createHash('sha256').update(seed).digest().readUInt32LE();
    const hasReferenceRoute = this.optionalExports.has('referenceRoute');
    const hasSummarize = this.optionalExports.has('summarize');
    const bootstrap = `"use strict";
(() => {
  const __stringify = JSON.stringify;
  const __parse = JSON.parse;
  const __EvalError = EvalError;
  const __Error = Error;
  const __Proxy = Proxy;
  const __Reflect = Reflect;
  const __contract = (code) => { const err = new __Error(); err.code = code; throw err; };
  const __disallowCodeGen = () => {
    const err = new __EvalError('Code generation from strings disallowed for this context');
    err.code = 'CODE_GEN_DISALLOWED';
    throw err;
  };
  const __FunctionProto = Function.prototype;
  const __extraFnProtos = [async function(){}, function*(){}, async function*(){}].map(fn => Object.getPrototypeOf(fn));
  Object.defineProperty(globalThis, 'eval', { value: __disallowCodeGen, writable: false, configurable: false });
  Object.defineProperty(globalThis, 'Function', { value: __disallowCodeGen, writable: false, configurable: false });
  Object.defineProperty(__FunctionProto, 'constructor', { value: __disallowCodeGen, writable: false, configurable: false });
  for (const proto of __extraFnProtos) {
    if (proto) Object.defineProperty(proto, 'constructor', { value: __disallowCodeGen, writable: false, configurable: false });
  }
  // Bound binary buffer allocations so large TypedArray/ArrayBuffer allocations cannot bypass heap caps.
  let __binaryBytes = 0;
  const __binaryCap = ${SANDBOX_BINARY_BUFFER_LIMIT_BYTES};
  const __chargeBinary = (bytes) => {
    const n = Number(bytes);
    if (!Number.isFinite(n) || n < 0 || __binaryBytes + n > __binaryCap) __contract('MEMORY_LIMIT');
    __binaryBytes += n;
  };
  for (const name of ['ArrayBuffer', 'SharedArrayBuffer', 'Int8Array', 'Uint8Array', 'Uint8ClampedArray', 'Int16Array', 'Uint16Array', 'Int32Array', 'Uint32Array', 'Float32Array', 'Float64Array', 'BigInt64Array', 'BigUint64Array']) {
    const Ctor = globalThis[name];
    if (typeof Ctor !== 'function') continue;
    const bpe = Number(Ctor.BYTES_PER_ELEMENT) || 1;
    const wrapped = new __Proxy(Ctor, {
      construct(target, args, newTarget) {
        if (typeof args[0] === 'number') __chargeBinary(args[0] * bpe);
        else if (args[0] && typeof args[0].length === 'number' && !ArrayBuffer.isView(args[0])) __chargeBinary(args[0].length * bpe);
        const inst = __Reflect.construct(target, args, newTarget === wrapped ? target : newTarget);
        if (typeof inst?.byteLength === 'number' && !(args[0] instanceof ArrayBuffer)) {
          if (inst.byteLength > __binaryCap || __binaryBytes > __binaryCap) __contract('MEMORY_LIMIT');
        }
        return inst;
      },
    });
    Object.defineProperty(globalThis, name, { value: wrapped, writable: false, configurable: false });
  }
  Math.random = undefined;
  globalThis.Date = undefined;
  let __seed = ${hash};
  const __ctx = {
    tick: 0,
    now: 0,
    random() {
      __seed = (Math.imul(__seed, 1664525) + 1013904223) >>> 0;
      return __seed / 4294967296;
    },
  };
  let __state;
  const __exports = (() => {
${source}
    return {
      meta,
      setup,
      validateAction,
      applyAction,
      isGameOver,
      viewFor,
      referenceRoute: ${hasReferenceRoute ? '(typeof referenceRoute === "function" ? referenceRoute : undefined)' : 'undefined'},
      summarize: ${hasSummarize ? '(typeof summarize === "function" ? summarize : undefined)' : 'undefined'},
    };
  })();
  if ([__exports.setup, __exports.validateAction, __exports.applyAction, __exports.isGameOver, __exports.viewFor].some(f => typeof f !== 'function')) {
    __contract('INVALID_FUNCTIONS');
  }
  return {
    metaJson() { return __stringify(__exports.meta); },
    setup(playersJson) {
      __state = __exports.setup(__ctx, __parse(playersJson));
      if (__state === undefined || __state?.then) __contract('SETUP_SYNC');
      __stringify(__state);
    },
    tick(tick, tickRate) {
      __ctx.tick = tick;
      __ctx.now = tick * 1000 / tickRate;
      if (__exports.meta && __exports.meta.serverTick === true) {
        __state = __exports.applyAction(__state, null, { type: 'tick' }, __ctx);
      }
    },
    membership(payloadJson) {
      if (__exports.meta && __exports.meta.serverTick === true) {
        __state = __exports.applyAction(__state, null, __parse(payloadJson), __ctx);
      }
    },
    apply(playerJson, actionJson, dryRun) {
      const player = __parse(playerJson);
      const action = __parse(actionJson);
      const valid = __exports.validateAction(__state, player, action, __ctx);
      if (typeof valid !== 'boolean') __contract('VALIDATE_BOOL');
      if (valid || dryRun) {
        __state = __exports.applyAction(__state, player, action, __ctx);
        if (__state === undefined || __state?.then) __contract('APPLY_SYNC');
        __stringify(__state);
      }
    },
    view(playerJson) {
      const view = __exports.viewFor(__state, __parse(playerJson), __ctx);
      if (view?.then) __contract('VIEW_SYNC');
      return __stringify(view);
    },
    referenceRoute(index) {
      if (typeof __exports.referenceRoute !== 'function') __contract('NO_REF_ROUTE');
      return __stringify(__exports.referenceRoute(index));
    },
    summary(playerJson) {
      const out = typeof __exports.summarize === 'function'
        ? __exports.summarize(__parse(__stringify(__state)))
        : __exports.viewFor(__state, __parse(playerJson), __ctx);
      return __stringify(out);
    },
    over() { return __stringify(__exports.isGameOver(__state, __ctx)); },
  };
})();`;

    try {
      const apiHandle = this.withTimeout(SANDBOX_INIT_TIMEOUT_MS, (didTimeout) => {
        const res = context.evalCode(bootstrap, 'logic.js');
        if ('error' in res && res.error) throw classifySandboxError(runtime, context, res.error, didTimeout());
        return (res as { value: QuickJSHandle }).value;
      });
      const getMethod = (name: string): QuickJSHandle => {
        const handle = context.getProp(apiHandle, name);
        box.handles.push(handle);
        return handle;
      };
      box.handles.push(apiHandle);
      this.api = {
        api: apiHandle,
        metaJson: getMethod('metaJson'),
        setup: getMethod('setup'),
        tick: getMethod('tick'),
        membership: getMethod('membership'),
        apply: getMethod('apply'),
        view: getMethod('view'),
        referenceRoute: getMethod('referenceRoute'),
        summary: getMethod('summary'),
        over: getMethod('over'),
      };
      const rawMeta = this.callString(this.api.metaJson);
      if (typeof rawMeta !== 'string') {
        throw new GameError('Invalid player limits', 400, 'GAME_LOGIC_RUNTIME_ERROR', false);
      }
      this.meta = JSON.parse(rawMeta);
      if (
        !this.meta
        || !Number.isInteger(this.meta.minPlayers)
        || !Number.isInteger(this.meta.maxPlayers)
        || this.meta.minPlayers < 1
        || this.meta.maxPlayers < this.meta.minPlayers
        || this.meta.maxPlayers > 32
      ) {
        throw new GameError('Invalid player limits', 400, 'GAME_LOGIC_RUNTIME_ERROR', false);
      }
      this.meta.tickRate ??= 20;
      if (!Number.isFinite(this.meta.tickRate) || this.meta.tickRate < 1 || this.meta.tickRate > 60) {
        throw new GameError('tickRate must be 1–60 Hz', 400, 'GAME_LOGIC_RUNTIME_ERROR', false);
      }
      runtimeFinalizer.register(this, box, this);
    } catch (error) {
      disposeBox(box);
      throw error;
    }
  }

  dispose(): void {
    runtimeFinalizer.unregister(this);
    disposeBox(this.box);
  }

  private withTimeout<T>(timeoutMs: number, fn: (didTimeout: () => boolean) => T): T {
    if (this.box.disposed) {
      throw new GameError('Game logic runtime has been disposed', 400, 'GAME_LOGIC_RUNTIME_ERROR', false);
    }
    const deadline = Date.now() + timeoutMs;
    let interrupted = false;
    this.box.runtime.setInterruptHandler(() => {
      if (Date.now() >= deadline) {
        interrupted = true;
        return true;
      }
      return false;
    });
    try {
      return fn(() => interrupted);
    } finally {
      if (!this.box.disposed) this.box.runtime.removeInterruptHandler();
    }
  }

  private call(fnHandle: QuickJSHandle, args: Array<string | number | boolean> = []): QuickJSHandle {
    const context = this.box.context;
    const argHandles: QuickJSHandle[] = [];
    try {
      for (const arg of args) {
        if (typeof arg === 'string') argHandles.push(context.newString(arg));
        else if (typeof arg === 'number') argHandles.push(context.newNumber(arg));
        else argHandles.push(arg ? context.true : context.false);
      }
      return this.withTimeout(SANDBOX_CALL_TIMEOUT_MS, (didTimeout) => {
        const res = context.callFunction(fnHandle, this.api.api, ...argHandles);
        if ('error' in res && res.error) throw classifySandboxError(this.box.runtime, context, res.error, didTimeout());
        return (res as { value: QuickJSHandle }).value;
      });
    } finally {
      for (const handle of argHandles) handle.dispose();
    }
  }

  private callVoid(fnHandle: QuickJSHandle, args: Array<string | number | boolean> = []): void {
    const result = this.call(fnHandle, args);
    result.dispose();
  }

  private callString(fnHandle: QuickJSHandle, args: Array<string | number | boolean> = []): string | undefined {
    const result = this.call(fnHandle, args);
    try {
      if (this.box.context.typeof(result) !== 'string') return undefined;
      return this.box.context.getString(result);
    } finally {
      result.dispose();
    }
  }

  setup(players: string[]) {
    this.callVoid(this.api.setup, [JSON.stringify(players)]);
  }

  tick(tick: number) {
    this.callVoid(this.api.tick, [tick, this.meta.tickRate]);
  }

  membership(player: string, connected: boolean, expired = false) {
    this.callVoid(this.api.membership, [JSON.stringify({ type: 'membership', player, connected, expired })]);
  }

  apply(player: string, action: unknown, dryRun = false) {
    this.callVoid(this.api.apply, [JSON.stringify(player), JSON.stringify(action ?? null), dryRun]);
  }

  view(player: string) {
    const result = this.callString(this.api.view, [JSON.stringify(player)]);
    if (typeof result !== 'string' || result.length > 1024 * 1024) {
      throw new GameError('viewFor must return JSON under 1 MiB', 400, 'GAME_LOGIC_RUNTIME_ERROR', false);
    }
    return JSON.parse(result);
  }

  referenceRoute(index: number) {
    if (!this.optionalExports.has('referenceRoute')) {
      throw new GameError('logic.js does not export referenceRoute(playerIndex)', 400, 'GAME_LOGIC_RUNTIME_ERROR', false);
    }
    const result = this.callString(this.api.referenceRoute, [index]);
    if (typeof result !== 'string' || result.length > 1024 * 1024) {
      throw new GameError('referenceRoute must return a JSON route under 1 MiB', 400, 'GAME_LOGIC_RUNTIME_ERROR', false);
    }
    return JSON.parse(result);
  }

  summary(player: string) {
    const json = this.callString(this.api.summary, [JSON.stringify(player)]);
    if (typeof json !== 'string' || json.length > 32768) {
      throw new GameError('Simulation summary must be JSON under 32 KiB; export summarize(state) for large views', 400, 'GAME_LOGIC_RUNTIME_ERROR', false);
    }
    return JSON.parse(json);
  }

  over(): { over: boolean; winners?: string[] } {
    const raw = this.callString(this.api.over);
    const result = typeof raw === 'string' ? JSON.parse(raw) : undefined;
    if (
      typeof result?.over !== 'boolean'
      || (result.winners !== undefined && (!Array.isArray(result.winners) || result.winners.some((id: unknown) => typeof id !== 'string')))
    ) {
      throw new GameError('Invalid isGameOver result', 400, 'GAME_LOGIC_RUNTIME_ERROR', false);
    }
    return result;
  }
}
