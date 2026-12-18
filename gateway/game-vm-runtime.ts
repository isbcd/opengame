import { createHash } from 'node:crypto';
import type { Duplex } from 'node:stream';
import vm from 'node:vm';
import { GameError } from '../shared/game-error.ts';
import { runtimeEnv } from '../shared/runtime-env.ts';
// Vendored so packaged builds, which ship without node_modules, can still parse game logic.
import { parse as parseModule } from '../shared/vendor/acorn.mjs';

/** Required named ESM exports for deterministic server-side game logic modules. */
const REQUIRED_LOGIC_EXPORTS = ['meta', 'setup', 'validateAction', 'applyAction', 'isGameOver', 'viewFor'] as const;

export const IN_PROCESS_GAME_VM_DISABLED_MESSAGE =
  'In-process game script execution is disabled for security';
export const GAME_LOGIC_RUNTIME_DISABLED_CODE = 'GAME_LOGIC_RUNTIME_DISABLED';

/**
 * In-process Node.js `vm` execution of untrusted game `logic.js` is disabled by default.
 * It can only be opted into in `local` mode for development or unit tests via
 * `APP_ALLOW_UNSAFE_IN_PROCESS_VM_RUNTIME=true`, and is unconditionally refused in `cloud` and `hybrid` modes.
 */
export function isInProcessGameVmRuntimeEnabled(): boolean {
  return runtimeEnv.deploymentMode() === 'local'
    && runtimeEnv.bool('allowUnsafeInProcessVmRuntime', false);
}

function createInProcessVmDisabledError(): GameError {
  return new GameError(
    IN_PROCESS_GAME_VM_DISABLED_MESSAGE,
    503,
    GAME_LOGIC_RUNTIME_DISABLED_CODE,
    false,
  );
}

export function assertInProcessGameVmRuntimeEnabled(): void {
  if (!isInProcessGameVmRuntimeEnabled()) {
    throw createInProcessVmDisabledError();
  }
}

export function endSocketWithVmDisabledResponse(socket: Duplex): void {
  if (!socket.destroyed) {
    socket.end(
      'HTTP/1.1 503 Service Unavailable\r\nContent-Type: text/plain; charset=utf-8\r\nConnection: close\r\n\r\n'
      + IN_PROCESS_GAME_VM_DISABLED_MESSAGE,
    );
  }
}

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

/** Each call runs inside a context with no host objects, loaders, clock or random source. */
export class GameRuntime {
  private context: vm.Context;
  private optionalExports = new Set<string>();
  meta: { minPlayers: number; maxPlayers: number; tickRate: number; simulationScope?: string };
  constructor(source: string, seed: string) {
    assertInProcessGameVmRuntimeEnabled();
    const ast = parseModule(source, { ecmaVersion: 'latest', sourceType: 'module' });
    const inspect = (node: any): void => {
      if (!node || typeof node !== 'object') return;
      const member = node.type === 'MemberExpression' && node.object?.type === 'Identifier';
      const property = node.computed ? node.property?.value : node.property?.name;
      if (node.type === 'ImportDeclaration' || node.type === 'ImportExpression' || node.type === 'Identifier' && node.name === 'require' || member && (node.object.name === 'Math' && property === 'random' || node.object.name === 'Date' && property === 'now')) throw new GameError('logic.js cannot import/require, Math.random or Date.now (use ctx.random() and ctx.now instead)', 400, 'GAME_LOGIC_RUNTIME_ERROR', false);
      for (const value of Object.values(node)) if (Array.isArray(value)) value.forEach(inspect); else if (value && typeof value === 'object') inspect(value);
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
        } else { exports.push(...node.specifiers.map((s: any) => s.exported.name)); replacements.push({ start: node.start, end: node.end, text: node.specifiers.map((s: any) => `const ${s.exported.name} = ${s.local.name};`).filter((_: string, i: number) => node.specifiers[i].exported.name !== node.specifiers[i].local.name).join('\n') }); }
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
    for (const replacement of replacements.sort((a,b) => b.start-a.start)) source = source.slice(0,replacement.start) + replacement.text + source.slice(replacement.end);
    this.context = vm.createContext(Object.create(null), { codeGeneration: { strings: false, wasm: false }, microtaskMode: 'afterEvaluate' });
    const hash = createHash('sha256').update(seed).digest().readUInt32LE();
    this.run(`"use strict"; Math.random=undefined; globalThis.Date=undefined; let seed=${hash}; const ctx={tick:0,now:0,random(){seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed/4294967296;}}; let state; ${source}\nif([setup,validateAction,applyAction,isGameOver,viewFor].some(f=>typeof f!=='function'))throw Error('Invalid logic functions');`);
    this.meta = JSON.parse(this.run('JSON.stringify(meta)'));
    if (!Number.isInteger(this.meta.minPlayers) || !Number.isInteger(this.meta.maxPlayers) || this.meta.minPlayers < 1 || this.meta.maxPlayers < this.meta.minPlayers || this.meta.maxPlayers > 32) throw new GameError('Invalid player limits', 400, 'GAME_LOGIC_RUNTIME_ERROR', false);
    this.meta.tickRate ??= 20;
    if (!Number.isFinite(this.meta.tickRate) || this.meta.tickRate < 1 || this.meta.tickRate > 60) throw new GameError('tickRate must be 1–60 Hz', 400, 'GAME_LOGIC_RUNTIME_ERROR', false);
  }
  private run(code: string): any {
    assertInProcessGameVmRuntimeEnabled();
    return vm.runInContext(code, this.context, { timeout: 50 });
  }
  setup(players: string[]) { this.run(`state=setup(ctx,${JSON.stringify(players)}); if(state===undefined || state?.then)throw Error('setup must return synchronous state'); JSON.stringify(state);`); }
  tick(tick: number) { this.run(`ctx.tick=${tick};ctx.now=${tick * 1000 / this.meta.tickRate}; if(meta.serverTick === true) state=applyAction(state,null,{type:'tick'},ctx);`); }
  membership(player: string, connected: boolean, expired = false) { this.run(`if(meta.serverTick === true) state=applyAction(state,null,${JSON.stringify({type:'membership',player,connected,expired})},ctx);`); }
  apply(player: string, action: unknown, dryRun = false) {
    this.run(`{const action=JSON.parse(${JSON.stringify(JSON.stringify(action))}); const valid=validateAction(state,${JSON.stringify(player)},action,ctx); if(typeof valid!=='boolean')throw Error('validateAction must return boolean'); if(valid||${dryRun}) {state=applyAction(state,${JSON.stringify(player)},action,ctx); if(state===undefined || state?.then)throw Error('applyAction must return synchronous state'); JSON.stringify(state);}}`);
  }
  view(player: string) {
    const result = this.run(`(() => { const view=viewFor(state,${JSON.stringify(player)},ctx); if(view?.then)throw Error('viewFor must return synchronous JSON'); return JSON.stringify(view); })()`);
    if (typeof result !== 'string' || result.length > 1024 * 1024) throw new GameError('viewFor must return JSON under 1 MiB', 400, 'GAME_LOGIC_RUNTIME_ERROR', false);
    return JSON.parse(result);
  }
  referenceRoute(index: number) {
    if(!this.optionalExports.has('referenceRoute'))throw new GameError('logic.js does not export referenceRoute(playerIndex)', 400, 'GAME_LOGIC_RUNTIME_ERROR', false);
    const result=this.run(`(()=>{if(typeof referenceRoute!=='function')throw Error('logic.js does not export referenceRoute(playerIndex)');return JSON.stringify(referenceRoute(${index}));})()`);
    if(typeof result!=='string'||result.length>1024*1024)throw new GameError('referenceRoute must return a JSON route under 1 MiB', 400, 'GAME_LOGIC_RUNTIME_ERROR', false);
    return JSON.parse(result);
  }
  summary(player: string) {
    const json=this.run(`JSON.stringify(${this.optionalExports.has('summarize')} && typeof summarize==='function'?summarize(JSON.parse(JSON.stringify(state))):viewFor(state,${JSON.stringify(player)},ctx))`);
    if(typeof json!=='string'||json.length>32768)throw new GameError('Simulation summary must be JSON under 32 KiB; export summarize(state) for large views', 400, 'GAME_LOGIC_RUNTIME_ERROR', false);
    return JSON.parse(json);
  }
  over(): { over: boolean; winners?: string[] } {
    const result = JSON.parse(this.run('JSON.stringify(isGameOver(state,ctx))'));
    if (typeof result?.over !== 'boolean' || (result.winners !== undefined && (!Array.isArray(result.winners) || result.winners.some((id: unknown) => typeof id !== 'string')))) throw new GameError('Invalid isGameOver result', 400, 'GAME_LOGIC_RUNTIME_ERROR', false);
    return result;
  }
}
