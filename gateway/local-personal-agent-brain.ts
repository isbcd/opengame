/**
 * Composite local Brain driver for Odi (Personal Agent).
 *
 * Resolution priority:
 * 1. Studio BYOK text LLM configured in `ProviderConnections(store)` (OpenAI / Anthropic / Google).
 * 2. Environment variable text LLM (`OPENMOTION_PERSONAL_AGENT_API_KEY`, `OPENAI_API_KEY`,
 *    `ANTHROPIC_API_KEY`, or `GEMINI_API_KEY`).
 * 3. Local signed-in Codex CLI (`app-server --listen stdio://`) reusing OpenMotion's
 *    isolated `CODEX_HOME`, `AssetAgentRpc`, and `dynamicTools` protocol.
 *
 * Returns `null` when no driver is available or fails, allowing `runtime.ts` to
 * fall back cleanly to deterministic routing.
 */
import { createHash } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import {
  createHttpLlmBrainPort,
  resolveEnvLlmConfig,
  type PersonalAgentHttpLlmConfig,
} from '../src/personal-agent/llm-client.ts';
import type {
  PersonalAgentBrainHistoryTurn,
  PersonalAgentBrainPort,
  PersonalAgentBrainSummarizeRequest,
  PersonalAgentBrainTurnRequest,
  PersonalAgentBrainTurnResult,
} from '../src/personal-agent/types.ts';
import type { WorkspaceStore } from '../workspace.ts';
import { agentInvocation, normalizeAgentModels, withCallerSurfaceEnv } from './agent-discovery.ts';
import { resolveAgent } from './agents.ts';
import { AssetAgentRpc, codexAppServerArgs } from './asset-chat.ts';
import { ProviderConnections } from './connections.ts';
import { publicProviderFetch } from './network.ts';
import { prepareManagedCodexHome } from './super-agent-codex.ts';

const CODEX_IDLE_TTL_MS = 5 * 60_000;
const CODEX_TURN_TIMEOUT_MS = 75_000;

const DEFAULT_PROTOCOL_MODELS: Record<'openai' | 'anthropic' | 'google', string> = {
  openai: 'gpt-4.1-mini',
  anthropic: 'claude-sonnet-4-20250514',
  google: 'gemini-2.5-flash',
};

function safeParseArgs(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return {};
    }
  }
  return {};
}

async function resolveByokLlmConfig(store: WorkspaceStore): Promise<PersonalAgentHttpLlmConfig | null> {
  const connections = new ProviderConnections(store);
  const [providers, models, defaults] = await Promise.all([
    connections.list(),
    connections.models(),
    connections.defaults(),
  ]);

  type TextProtocol = 'openai' | 'anthropic' | 'google';
  const isTextProtocol = (protocol: string): protocol is TextProtocol =>
    protocol === 'openai' || protocol === 'anthropic' || protocol === 'google';
  const usableProviders = providers.filter((p): p is typeof p & { protocol: TextProtocol } =>
    p.available
    && !p.setupRequired
    && isTextProtocol(p.protocol),
  );
  if (usableProviders.length === 0) return null;

  const textModels = models.filter((m) => m.enabled && m.kind === 'text');
  const preferredDefaultId = defaults.text;

  // Try the user's explicit default text model first.
  if (preferredDefaultId) {
    const model = textModels.find((m) => m.id === preferredDefaultId);
    const provider = model ? usableProviders.find((p) => p.id === model.provider) : undefined;
    if (model && provider) {
      const [apiKey, baseUrl] = await Promise.all([
        connections.credential(provider.id),
        connections.baseUrl(provider.id),
      ]);
      if (apiKey && baseUrl) {
        return {
          provider: provider.id,
          protocol: provider.protocol,
          baseUrl,
          apiKey,
          model: model.modelId,
        };
      }
    }
  }

  // Otherwise pick the first available text model or protocol default.
  for (const provider of usableProviders) {
    const [apiKey, baseUrl] = await Promise.all([
      connections.credential(provider.id),
      connections.baseUrl(provider.id),
    ]);
    if (!apiKey || !baseUrl) continue;
    const providerModel = textModels.find((m) => m.provider === provider.id);
    return {
      provider: provider.id,
      protocol: provider.protocol,
      baseUrl,
      apiKey,
      model: providerModel?.modelId ?? DEFAULT_PROTOCOL_MODELS[provider.protocol],
    };
  }

  return null;
}

function hashInstructions(instructions: string, toolNames: readonly string[]): string {
  return createHash('sha256')
    .update(`${instructions}\n--tools--\n${toolNames.join(',')}`, 'utf8')
    .digest('hex')
    .slice(0, 24);
}

function formatHistoryForFirstTurn(history: readonly PersonalAgentBrainHistoryTurn[]): string {
  if (history.length === 0) return '';
  const lines = history.map((h) => `${h.role === 'user' ? 'User' : 'Assistant'}: ${h.text}`);
  return `<odi_recent_history>\n${lines.join('\n\n')}\n</odi_recent_history>\n\n`;
}

async function pickCodexFastModel(
  rpc: AssetAgentRpc,
  preferredModel?: string,
): Promise<{ model?: string; effort: string | null }> {
  let first: { model?: string; effort: string | null } | undefined;
  let cursor: string | undefined;
  for (let page = 0; page < 4; page += 1) {
    const result = await rpc.request('model/list', cursor ? { cursor } : {}).catch(() => null);
    const entries = Array.isArray(result?.data)
      ? result.data
      : Array.isArray(result?.models)
        ? result.models
        : [];
    for (const entry of entries) {
      const [model] = normalizeAgentModels([entry]);
      if (!model) continue;
      const effort = model.reasoning?.includes('low')
        ? 'low'
        : model.reasoning?.find((level) => level === entry?.defaultReasoningEffort) ?? model.reasoning?.[0] ?? null;
      const choice = { model: model.id, effort };
      if (preferredModel && model.id === preferredModel) return choice;
      if (entry?.isDefault === true) return choice;
      first ??= choice;
    }
    if (typeof result?.nextCursor !== 'string' || !result.nextCursor || result.nextCursor === cursor) break;
    cursor = result.nextCursor;
  }
  return first ?? { effort: null };
}

type ActiveCodexTurnHandlers = {
  executeTool: PersonalAgentBrainTurnRequest['executeTool'];
  itemTexts: Map<string, string>;
  resolve: (text: string) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
  settled: boolean;
};

type WarmCodexSession = {
  rpc: AssetAgentRpc;
  threadId: string;
  instructionsHash: string;
  model?: string;
  effort: string | null;
  idleTimer?: NodeJS.Timeout;
  activeTurn: ActiveCodexTurnHandlers | null;
};

class CodexOdiBrain {
  private readonly store: WorkspaceStore;
  private warm: WarmCodexSession | null = null;
  private turnQueue: Promise<unknown> = Promise.resolve();
  private closed = false;
  private pendingReset = false;

  constructor(store: WorkspaceStore) {
    this.store = store;
  }

  resetSession(): void {
    if (this.warm && this.warm.activeTurn) {
      this.pendingReset = true;
      return;
    }
    this.pendingReset = false;
    this.teardownWarm();
  }

  private clearIdleTimer(session: WarmCodexSession | null): void {
    if (session?.idleTimer) {
      clearTimeout(session.idleTimer);
      session.idleTimer = undefined;
    }
  }

  private armIdleTimer(session: WarmCodexSession): void {
    this.clearIdleTimer(session);
    session.idleTimer = setTimeout(() => {
      if (this.warm === session && !session.activeTurn) {
        this.teardownWarm();
      }
    }, CODEX_IDLE_TTL_MS);
    session.idleTimer.unref?.();
  }

  private teardownWarm(): void {
    const current = this.warm;
    this.warm = null;
    if (!current) return;
    this.clearIdleTimer(current);
    if (current.activeTurn && !current.activeTurn.settled) {
      current.activeTurn.settled = true;
      clearTimeout(current.activeTurn.timer);
      current.activeTurn.reject(new Error('Codex Odi session closed.'));
      current.activeTurn = null;
    }
    current.rpc.close();
  }

  private async handleMessage(session: WarmCodexSession, message: any): Promise<void> {
    const { method, params: p = {}, id } = message ?? {};
    const turn = session.activeTurn;

    if (method === 'item/tool/call' && id !== undefined) {
      if (!turn || turn.settled) {
        session.rpc.send({
          id,
          result: { contentItems: [{ type: 'inputText', text: JSON.stringify({ error: 'No active Odi turn.' }) }], success: false },
        });
        return;
      }
      let ok = false;
      let output: unknown = { error: 'Tool call failed.' };
      try {
        const res = await turn.executeTool(String(p.tool ?? ''), safeParseArgs(p.arguments));
        ok = res.ok;
        output = res.output;
      } catch (err) {
        output = { error: err instanceof Error ? err.message : 'Tool call failed.' };
      }
      session.rpc.send({
        id,
        result: {
          contentItems: [{ type: 'inputText', text: JSON.stringify(output) }],
          success: ok,
        },
      });
      return;
    }

    if (id !== undefined && (method === 'item/commandExecution/requestApproval' || method === 'item/fileChange/requestApproval')) {
      // Odi acts strictly through its control-plane dynamicTools; never run shell or file mutations.
      session.rpc.send({ id, result: { decision: 'decline' } });
      return;
    }

    if (id !== undefined) {
      session.rpc.send({ id, error: { code: -32601, message: 'Unsupported host request in Odi Brain.' } });
      return;
    }

    if (!turn || turn.settled) return;

    if (method === 'item/agentMessage/delta') {
      const itemId = typeof p.itemId === 'string' && p.itemId ? p.itemId : '__default__';
      const prev = turn.itemTexts.get(itemId) ?? '';
      turn.itemTexts.set(itemId, prev + (typeof p.delta === 'string' ? p.delta : ''));
      return;
    }

    if (method === 'item/completed' && p.item?.type === 'agentMessage') {
      const itemId = typeof p.item.id === 'string' && p.item.id ? p.item.id : '__default__';
      if (typeof p.item.text === 'string') {
        turn.itemTexts.set(itemId, p.item.text);
      }
      return;
    }

    if (method === 'turn/completed') {
      turn.settled = true;
      clearTimeout(turn.timer);
      session.activeTurn = null;
      const errMsg = typeof p.turn?.error?.message === 'string' ? p.turn.error.message.trim() : '';
      if (errMsg) {
        turn.reject(new Error(errMsg));
        return;
      }
      const parts = [...turn.itemTexts.values()].map((s) => s.trim()).filter(Boolean);
      turn.resolve(parts.join('\n\n').trim());
      return;
    }

    if (method === 'error' && !p.willRetry) {
      turn.settled = true;
      clearTimeout(turn.timer);
      session.activeTurn = null;
      const errMsg = typeof p.error?.message === 'string' ? p.error.message : 'Codex turn error.';
      turn.reject(new Error(errMsg));
      this.teardownWarm();
    }
  }

  private async ensureSession(req: PersonalAgentBrainTurnRequest): Promise<{ session: WarmCodexSession; isFresh: boolean }> {
    const toolNames = req.tools.map((t) => t.name).sort();
    const instructionsHash = hashInstructions(req.instructions, toolNames);

    if (this.pendingReset) {
      this.pendingReset = false;
      this.teardownWarm();
    }

    if (this.warm && this.warm.instructionsHash === instructionsHash && this.warm.rpc.child.exitCode === null) {
      this.clearIdleTimer(this.warm);
      return { session: this.warm, isFresh: false };
    }

    this.teardownWarm();

    const bin = await resolveAgent('codex');
    if (!bin) throw new Error('Codex CLI is not installed.');

    const rootDir = (this.store.workspaceStore ?? this.store).directory;
    const cwd = path.join(rootDir, 'personal-agent', 'brain-work');
    await mkdir(cwd, { recursive: true, mode: 0o700 });

    const managedCodexHome = await prepareManagedCodexHome({
      superAgentRoot: path.join(rootDir, 'super-agent'),
    });
    const command = await agentInvocation(bin, codexAppServerArgs, { allowShell: true });
    const baseSpawnOptions = withCallerSurfaceEnv(command.spawnOptions, 'studio_super_agent');
    const spawnOptions = managedCodexHome
      ? { ...baseSpawnOptions, env: { ...baseSpawnOptions.env, CODEX_HOME: managedCodexHome } }
      : baseSpawnOptions;

    let sessionRef: WarmCodexSession | null = null;
    const rpc = new AssetAgentRpc(
      command.bin,
      cwd,
      (message) => {
        if (sessionRef && this.warm === sessionRef) {
          void this.handleMessage(sessionRef, message).catch((err) => {
            if (sessionRef?.activeTurn && !sessionRef.activeTurn.settled) {
              sessionRef.activeTurn.settled = true;
              clearTimeout(sessionRef.activeTurn.timer);
              sessionRef.activeTurn.reject(err instanceof Error ? err : new Error(String(err)));
              sessionRef.activeTurn = null;
            }
          });
        }
      },
      (error) => {
        if (sessionRef && this.warm === sessionRef) {
          const turn = sessionRef.activeTurn;
          if (turn && !turn.settled) {
            turn.settled = true;
            clearTimeout(turn.timer);
            turn.reject(error);
            sessionRef.activeTurn = null;
          }
          this.warm = null;
          this.clearIdleTimer(sessionRef);
        }
      },
      command.args,
      spawnOptions,
    );

    try {
      await rpc.request('initialize', {
        clientInfo: { name: 'openmotion_odi_brain', title: 'OpenMotion Odi Brain', version: '1.0.0' },
        capabilities: { experimentalApi: true },
      });
      rpc.send({ method: 'initialized' });

      const picked = await pickCodexFastModel(rpc, req.preferredModel);
      const dynamicTools = req.tools.map((t) => ({
        type: 'function' as const,
        name: t.name,
        description: t.description,
        inputSchema: t.inputSchema,
      }));
      const started = await rpc.request('thread/start', {
        cwd,
        approvalPolicy: 'on-request',
        sandbox: 'read-only',
        developerInstructions: req.instructions,
        ...(picked.model ? { model: picked.model } : {}),
        dynamicTools,
      });

      const threadId = typeof started?.thread?.id === 'string' ? started.thread.id : '';
      if (!threadId) throw new Error('Codex thread/start did not return a thread ID.');

      sessionRef = {
        rpc,
        threadId,
        instructionsHash,
        model: picked.model,
        effort: picked.effort,
        activeTurn: null,
      };
      this.warm = sessionRef;
      return { session: sessionRef, isFresh: true };
    } catch (err) {
      rpc.close();
      throw err;
    }
  }

  runTurn(req: PersonalAgentBrainTurnRequest): Promise<PersonalAgentBrainTurnResult | null> {
    if (this.closed) return Promise.resolve(null);
    const run = async (): Promise<PersonalAgentBrainTurnResult | null> => {
      if (this.closed) return null;
      const { session, isFresh } = await this.ensureSession(req);
      const historyPrefix = isFresh ? formatHistoryForFirstTurn(req.history) : '';
      const inputText = `${historyPrefix}<odi_context>\n${req.contextBlock}\n</odi_context>\n\n${req.userText}`;

      const text = await new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => {
          if (session.activeTurn && !session.activeTurn.settled) {
            session.activeTurn.settled = true;
            session.activeTurn = null;
            reject(new Error('Codex Odi turn timed out.'));
            this.teardownWarm();
          }
        }, CODEX_TURN_TIMEOUT_MS);
        timer.unref?.();

        session.activeTurn = {
          executeTool: req.executeTool,
          itemTexts: new Map(),
          resolve,
          reject,
          timer,
          settled: false,
        };

        void session.rpc.request('turn/start', {
          threadId: session.threadId,
          ...(session.model ? { model: session.model } : {}),
          effort: session.effort ?? null,
          input: [{ type: 'text', text: inputText }],
        }).catch((err) => {
          if (session.activeTurn && !session.activeTurn.settled) {
            session.activeTurn.settled = true;
            clearTimeout(session.activeTurn.timer);
            session.activeTurn = null;
            reject(err instanceof Error ? err : new Error(String(err)));
            this.teardownWarm();
          }
        });
      });

      if (this.pendingReset) {
        this.pendingReset = false;
        this.teardownWarm();
      } else if (this.warm === session) {
        this.armIdleTimer(session);
      }
      if (!text.trim()) return null;
      return {
        text: text.trim(),
        provider: 'codex',
        ...(session.model ? { model: session.model } : {}),
      };
    };

    const next = this.turnQueue.then(run, run);
    this.turnQueue = next.then(() => undefined, () => undefined);
    return next;
  }

  async close(): Promise<void> {
    this.closed = true;
    const current = this.warm;
    this.teardownWarm();
    if (current) {
      await current.rpc.closeAndWait(2000).catch(() => {});
    }
  }
}

export function createLocalPersonalAgentBrain(store: WorkspaceStore): PersonalAgentBrainPort {
  const byokHttp = createHttpLlmBrainPort(
    () => resolveByokLlmConfig(store),
    publicProviderFetch,
  );
  const envHttp = createHttpLlmBrainPort(
    () => resolveEnvLlmConfig(process.env),
    fetch,
  );
  const codexBrain = new CodexOdiBrain(store);

  return {
    async runTurn(req: PersonalAgentBrainTurnRequest): Promise<PersonalAgentBrainTurnResult | null> {
      // 1. Studio BYOK text LLM
      try {
        const res = await byokHttp.runTurn(req);
        if (res?.text.trim()) return res;
      } catch (err) {
        console.warn('[odi-brain] BYOK LLM failed, falling back:', err instanceof Error ? err.message : err);
      }

      // 2. Env text LLM
      try {
        const res = await envHttp.runTurn(req);
        if (res?.text.trim()) return res;
      } catch (err) {
        console.warn('[odi-brain] Env LLM failed, falling back:', err instanceof Error ? err.message : err);
      }

      // 3. Local signed-in Codex app-server agent
      try {
        const res = await codexBrain.runTurn(req);
        if (res?.text.trim()) return res;
      } catch (err) {
        console.warn('[odi-brain] Local Codex brain failed, falling back:', err instanceof Error ? err.message : err);
      }

      return null;
    },

    async summarize(req: PersonalAgentBrainSummarizeRequest): Promise<string | null> {
      try {
        const res = await byokHttp.summarize?.(req);
        if (res?.trim()) return res.trim();
      } catch (err) {
        console.warn('[odi-brain] BYOK summarize failed, trying fallback:', err instanceof Error ? err.message : err);
      }
      try {
        const res = await envHttp.summarize?.(req);
        if (res?.trim()) return res.trim();
      } catch (err) {
        console.warn('[odi-brain] Env summarize failed, falling back to extractive compaction:', err instanceof Error ? err.message : err);
      }
      return null;
    },

    resetSession(): void {
      codexBrain.resetSession();
    },

    async close(): Promise<void> {
      await codexBrain.close();
    },
  };
}
