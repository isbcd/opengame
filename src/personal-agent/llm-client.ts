/**
 * Zero-dependency multi-protocol HTTP LLM driver for Odi Brain.
 *
 * Supports OpenAI-compatible (`/chat/completions`), Anthropic (`/messages`),
 * and Google Gemini (`/models/:model:generateContent`) endpoints with
 * bounded multi-step tool calling.
 */
import type {
  PersonalAgentBrainHistoryTurn,
  PersonalAgentBrainPort,
  PersonalAgentBrainSummarizeRequest,
  PersonalAgentBrainToolDef,
  PersonalAgentBrainTurnRequest,
  PersonalAgentBrainTurnResult,
} from './types.ts';

export type PersonalAgentHttpLlmConfig = {
  provider: string;
  protocol: 'openai' | 'anthropic' | 'google';
  baseUrl: string;
  apiKey: string;
  model: string;
};

const MAX_TOOL_STEPS = 6;
const REQUEST_TIMEOUT_MS = 45_000;

export function resolveEnvLlmConfig(
  env: Record<string, string | undefined> = process.env,
): PersonalAgentHttpLlmConfig | null {
  const customKey = env.OPENMOTION_PERSONAL_AGENT_API_KEY?.trim();
  if (customKey) {
    const rawProto = (env.OPENMOTION_PERSONAL_AGENT_PROTOCOL?.trim().toLowerCase() ?? 'openai');
    const protocol: 'openai' | 'anthropic' | 'google' =
      rawProto === 'anthropic' || rawProto === 'google' ? rawProto : 'openai';
    const defaultBase = protocol === 'anthropic'
      ? 'https://api.anthropic.com/v1'
      : protocol === 'google'
        ? 'https://generativelanguage.googleapis.com/v1beta'
        : 'https://api.openai.com/v1';
    const defaultModel = protocol === 'anthropic'
      ? 'claude-sonnet-4-20250514'
      : protocol === 'google'
        ? 'gemini-2.5-flash'
        : 'gpt-4.1-mini';
    return {
      provider: 'env-custom',
      protocol,
      baseUrl: (env.OPENMOTION_PERSONAL_AGENT_BASE_URL?.trim() || defaultBase).replace(/\/+$/, ''),
      apiKey: customKey,
      model: env.OPENMOTION_PERSONAL_AGENT_MODEL?.trim() || defaultModel,
    };
  }
  const openaiKey = env.OPENAI_API_KEY?.trim();
  if (openaiKey) {
    return {
      provider: 'openai',
      protocol: 'openai',
      baseUrl: (env.OPENAI_BASE_URL?.trim() || 'https://api.openai.com/v1').replace(/\/+$/, ''),
      apiKey: openaiKey,
      model: env.OPENMOTION_PERSONAL_AGENT_MODEL?.trim() || 'gpt-4.1-mini',
    };
  }
  const anthropicKey = env.ANTHROPIC_API_KEY?.trim();
  if (anthropicKey) {
    return {
      provider: 'anthropic',
      protocol: 'anthropic',
      baseUrl: (env.ANTHROPIC_BASE_URL?.trim() || 'https://api.anthropic.com/v1').replace(/\/+$/, ''),
      apiKey: anthropicKey,
      model: env.OPENMOTION_PERSONAL_AGENT_MODEL?.trim() || 'claude-sonnet-4-20250514',
    };
  }
  const geminiKey = env.GEMINI_API_KEY?.trim();
  if (geminiKey) {
    return {
      provider: 'google',
      protocol: 'google',
      baseUrl: (env.GEMINI_BASE_URL?.trim() || 'https://generativelanguage.googleapis.com/v1beta').replace(/\/+$/, ''),
      apiKey: geminiKey,
      model: env.OPENMOTION_PERSONAL_AGENT_MODEL?.trim() || 'gemini-2.5-flash',
    };
  }
  return null;
}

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

export function buildTurnUserContent(contextBlock: string, userText: string): string {
  const trimmedContext = contextBlock.trim();
  if (!trimmedContext) return userText;
  return `<odi_context>\n${trimmedContext}\n</odi_context>\n\n${userText}`;
}

function buildCombinedSignal(parent?: AbortSignal): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error('Odi Brain LLM request timed out')), REQUEST_TIMEOUT_MS);
  timer.unref?.();
  const onParentAbort = () => controller.abort(parent?.reason);
  if (parent) {
    if (parent.aborted) controller.abort(parent.reason);
    else parent.addEventListener('abort', onParentAbort, { once: true });
  }
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      parent?.removeEventListener('abort', onParentAbort);
    },
  };
}

async function postJson(
  fetcher: typeof fetch,
  url: string,
  headers: Record<string, string>,
  body: unknown,
  parentSignal?: AbortSignal,
): Promise<any> {
  const { signal, cleanup } = buildCombinedSignal(parentSignal);
  try {
    const res = await fetcher(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
      signal,
    });
    const text = await res.text();
    let parsed: any = {};
    try {
      parsed = text ? JSON.parse(text) : {};
    } catch {
      parsed = {};
    }
    if (!res.ok) {
      const msg = typeof parsed?.error?.message === 'string'
        ? parsed.error.message
        : typeof parsed?.error === 'string'
          ? parsed.error
          : `LLM HTTP ${res.status}`;
      throw new Error(msg);
    }
    return parsed;
  } finally {
    cleanup();
  }
}

async function runOpenAiLoop(
  config: PersonalAgentHttpLlmConfig,
  req: PersonalAgentBrainTurnRequest,
  fetcher: typeof fetch,
): Promise<PersonalAgentBrainTurnResult | null> {
  const url = `${config.baseUrl.replace(/\/+$/, '')}/chat/completions`;
  const headers = { Authorization: `Bearer ${config.apiKey}` };
  const tools = req.tools.map((t: PersonalAgentBrainToolDef) => ({
    type: 'function',
    function: {
      name: t.name,
      description: t.description,
      parameters: t.inputSchema,
    },
  }));
  const messages: Array<Record<string, unknown>> = [
    { role: 'system', content: req.instructions },
    ...req.history.map((h: PersonalAgentBrainHistoryTurn) => ({ role: h.role, content: h.text })),
    { role: 'user', content: buildTurnUserContent(req.contextBlock, req.userText) },
  ];

  const activeModel = req.preferredModel?.trim() || config.model;
  for (let step = 0; step <= MAX_TOOL_STEPS; step += 1) {
    const isFinalSynthesis = step === MAX_TOOL_STEPS;
    const payload: Record<string, unknown> = {
      model: activeModel,
      messages,
      ...(isFinalSynthesis ? {} : { tools, tool_choice: 'auto' }),
    };
    const body = await postJson(fetcher, url, headers, payload, req.signal);
    const choice = body?.choices?.[0];
    const msg = choice?.message ?? {};
    const toolCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
    const contentText = typeof msg.content === 'string' ? msg.content.trim() : '';

    if (toolCalls.length === 0 || isFinalSynthesis) {
      return contentText ? { text: contentText, provider: config.provider, model: activeModel } : null;
    }

    messages.push({
      role: 'assistant',
      content: msg.content ?? null,
      tool_calls: toolCalls,
    });

    for (const call of toolCalls) {
      const fnName = typeof call?.function?.name === 'string' ? call.function.name : '';
      const fnArgs = safeParseArgs(call?.function?.arguments);
      const res = await req.executeTool(fnName, fnArgs);
      messages.push({
        role: 'tool',
        tool_call_id: String(call?.id ?? fnName),
        content: JSON.stringify(res.ok ? res.output : { error: res.output }),
      });
    }
  }
  return null;
}

async function runAnthropicLoop(
  config: PersonalAgentHttpLlmConfig,
  req: PersonalAgentBrainTurnRequest,
  fetcher: typeof fetch,
): Promise<PersonalAgentBrainTurnResult | null> {
  const base = config.baseUrl.replace(/\/+$/, '');
  const url = /\/v\d+$/.test(base) ? `${base}/messages` : `${base}/v1/messages`;
  const headers = {
    'x-api-key': config.apiKey,
    'anthropic-version': '2023-06-01',
  };
  const tools = req.tools.map((t: PersonalAgentBrainToolDef) => ({
    name: t.name,
    description: t.description,
    input_schema: t.inputSchema,
  }));
  const messages: Array<Record<string, unknown>> = [
    ...req.history.map((h: PersonalAgentBrainHistoryTurn) => ({ role: h.role, content: h.text })),
    { role: 'user', content: buildTurnUserContent(req.contextBlock, req.userText) },
  ];

  const activeModel = req.preferredModel?.trim() || config.model;
  for (let step = 0; step <= MAX_TOOL_STEPS; step += 1) {
    const isFinalSynthesis = step === MAX_TOOL_STEPS;
    const payload: Record<string, unknown> = {
      model: activeModel,
      max_tokens: 1600,
      system: req.instructions,
      messages,
      ...(isFinalSynthesis ? {} : { tools }),
    };
    const body = await postJson(fetcher, url, headers, payload, req.signal);
    const contentBlocks = Array.isArray(body?.content) ? body.content : [];
    const textParts = contentBlocks
      .filter((b: any) => b?.type === 'text' && typeof b.text === 'string')
      .map((b: any) => b.text.trim())
      .filter(Boolean);
    const toolUses = contentBlocks.filter((b: any) => b?.type === 'tool_use');

    if (toolUses.length === 0 || isFinalSynthesis) {
      const joined = textParts.join('\n\n').trim();
      return joined ? { text: joined, provider: config.provider, model: activeModel } : null;
    }

    messages.push({ role: 'assistant', content: contentBlocks });
    const toolResults: Array<Record<string, unknown>> = [];
    for (const call of toolUses) {
      const res = await req.executeTool(String(call.name ?? ''), safeParseArgs(call.input));
      toolResults.push({
        type: 'tool_result',
        tool_use_id: String(call.id ?? call.name),
        content: JSON.stringify(res.output),
        ...(res.ok ? {} : { is_error: true }),
      });
    }
    messages.push({ role: 'user', content: toolResults });
  }
  return null;
}

async function runGoogleLoop(
  config: PersonalAgentHttpLlmConfig,
  req: PersonalAgentBrainTurnRequest,
  fetcher: typeof fetch,
): Promise<PersonalAgentBrainTurnResult | null> {
  const activeModel = req.preferredModel?.trim() || config.model;
  const base = config.baseUrl.replace(/\/+$/, '');
  const url = `${base}/models/${encodeURIComponent(activeModel)}:generateContent`;
  const headers = { 'x-goog-api-key': config.apiKey };
  const functionDeclarations = req.tools.map((t: PersonalAgentBrainToolDef) => ({
    name: t.name,
    description: t.description,
    parameters: t.inputSchema,
  }));
  const contents: Array<Record<string, unknown>> = [
    ...req.history.map((h: PersonalAgentBrainHistoryTurn) => ({
      role: h.role === 'assistant' ? 'model' : 'user',
      parts: [{ text: h.text }],
    })),
    { role: 'user', parts: [{ text: buildTurnUserContent(req.contextBlock, req.userText) }] },
  ];

  for (let step = 0; step <= MAX_TOOL_STEPS; step += 1) {
    const isFinalSynthesis = step === MAX_TOOL_STEPS;
    const payload: Record<string, unknown> = {
      systemInstruction: {
        parts: [{ text: req.instructions }],
      },
      contents,
      ...(isFinalSynthesis ? {} : { tools: [{ functionDeclarations }] }),
    };
    const body = await postJson(fetcher, url, headers, payload, req.signal);
    const parts = Array.isArray(body?.candidates?.[0]?.content?.parts)
      ? body.candidates[0].content.parts
      : [];
    const fnCalls = parts.filter((p: any) => p?.functionCall && typeof p.functionCall.name === 'string');
    const textParts = parts
      .filter((p: any) => typeof p?.text === 'string')
      .map((p: any) => p.text.trim())
      .filter(Boolean);

    if (fnCalls.length === 0 || isFinalSynthesis) {
      const joined = textParts.join('\n\n').trim();
      return joined ? { text: joined, provider: config.provider, model: activeModel } : null;
    }

    contents.push({ role: 'model', parts });
    const responseParts: Array<Record<string, unknown>> = [];
    for (const part of fnCalls) {
      const call = part.functionCall;
      const res = await req.executeTool(call.name, safeParseArgs(call.args));
      responseParts.push({
        functionResponse: {
          name: call.name,
          response: res.ok ? (typeof res.output === 'object' && res.output !== null ? res.output : { result: res.output }) : { error: res.output },
        },
      });
    }
    contents.push({ role: 'user', parts: responseParts });
  }
  return null;
}

async function runSummarizeRequest(
  config: PersonalAgentHttpLlmConfig,
  req: PersonalAgentBrainSummarizeRequest,
  fetcher: typeof fetch,
): Promise<string | null> {
  const maxTokens = Math.max(200, Math.min(2400, req.maxTokens ?? 1200));
  const model = req.preferredModel?.trim() || config.model;
  if (config.protocol === 'anthropic') {
    const base = config.baseUrl.replace(/\/+$/, '');
    const url = /\/v\d+$/.test(base) ? `${base}/messages` : `${base}/v1/messages`;
    const body = await postJson(
      fetcher,
      url,
      { 'x-api-key': config.apiKey, 'anthropic-version': '2023-06-01' },
      {
        model,
        max_tokens: maxTokens,
        system: req.instructions,
        messages: [{ role: 'user', content: req.userText }],
      },
      req.signal,
    );
    const blocks = Array.isArray(body?.content) ? body.content : [];
    const text = blocks
      .filter((b: any) => b?.type === 'text' && typeof b.text === 'string')
      .map((b: any) => b.text.trim())
      .filter(Boolean)
      .join('\n\n')
      .trim();
    return text || null;
  }
  if (config.protocol === 'google') {
    const base = config.baseUrl.replace(/\/+$/, '');
    const url = `${base}/models/${encodeURIComponent(model)}:generateContent`;
    const body = await postJson(
      fetcher,
      url,
      { 'x-goog-api-key': config.apiKey },
      {
        systemInstruction: { parts: [{ text: req.instructions }] },
        contents: [{ role: 'user', parts: [{ text: req.userText }] }],
        generationConfig: { maxOutputTokens: maxTokens },
      },
      req.signal,
    );
    const parts = Array.isArray(body?.candidates?.[0]?.content?.parts)
      ? body.candidates[0].content.parts
      : [];
    const text = parts
      .filter((p: any) => typeof p?.text === 'string')
      .map((p: any) => p.text.trim())
      .filter(Boolean)
      .join('\n\n')
      .trim();
    return text || null;
  }
  const url = `${config.baseUrl.replace(/\/+$/, '')}/chat/completions`;
  const body = await postJson(
    fetcher,
    url,
    { Authorization: `Bearer ${config.apiKey}` },
    {
      model,
      max_tokens: maxTokens,
      messages: [
        { role: 'system', content: req.instructions },
        { role: 'user', content: req.userText },
      ],
    },
    req.signal,
  );
  const content = body?.choices?.[0]?.message?.content;
  return typeof content === 'string' && content.trim() ? content.trim() : null;
}

export function createHttpLlmBrainPort(
  resolveConfig: () => Promise<PersonalAgentHttpLlmConfig | null> | PersonalAgentHttpLlmConfig | null,
  fetcher: typeof fetch = fetch,
): PersonalAgentBrainPort {
  return {
    async runTurn(req: PersonalAgentBrainTurnRequest): Promise<PersonalAgentBrainTurnResult | null> {
      const config = await resolveConfig();
      if (!config || !config.apiKey || !config.baseUrl || !config.model) {
        return null;
      }
      if (config.protocol === 'anthropic') {
        return runAnthropicLoop(config, req, fetcher);
      }
      if (config.protocol === 'google') {
        return runGoogleLoop(config, req, fetcher);
      }
      return runOpenAiLoop(config, req, fetcher);
    },
    async summarize(req: PersonalAgentBrainSummarizeRequest): Promise<string | null> {
      const config = await resolveConfig();
      if (!config || !config.apiKey || !config.baseUrl || !config.model) {
        return null;
      }
      return runSummarizeRequest(config, req, fetcher);
    },
  };
}
