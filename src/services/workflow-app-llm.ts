import { setTimeout as delay } from 'node:timers/promises';
import type {
  WorkflowAppDramaAdConfig,
  WorkflowAppDramaPlan,
  WorkflowAppPlanBeat,
  WorkflowAppPlanCharacter,
} from '../../shared/workflow-apps.ts';
import { amrPilotAuthFromConfig, type AmrPilotAuthClient, type AmrPilotGrant } from '../auth/amr-pilot-auth.ts';
import type { AuthContext } from '../contracts/auth.ts';
import type { AppConfig } from '../infra/config.ts';
import type { Logger } from '../infra/logger.ts';
import { buildSrtFromBeats, type WorkflowAppLlmPlanInput, type WorkflowAppLlmPort } from './workflow-app-runner-helpers.ts';

interface PilotListedModel {
  readonly provider: string;
  readonly id: string;
  readonly default?: boolean;
}

interface PilotHistoryItem {
  readonly type?: string;
  readonly text?: string;
}

export class WorkflowAppLeaseLostError extends Error {
  constructor() {
    super('Workflow run lease lost or run cancelled during LLM script planning');
    this.name = 'WorkflowAppLeaseLostError';
  }
}

export interface PilotWorkflowAppLlmDeps {
  readonly config: Pick<AppConfig, 'PILOT_URLS'> & Parameters<typeof amrPilotAuthFromConfig>[0];
  readonly amrPilotAuth?: Pick<AmrPilotAuthClient, 'resolveIdentity' | 'issuePilotGrant' | 'revokePilotGrant'>;
  readonly fetchImpl?: typeof fetch;
  readonly logger?: Logger;
  readonly pollInitialMs?: number;
  readonly pollMaxMs?: number;
  readonly heartbeatIntervalMs?: number;
  readonly timeoutMs?: number;
}

const PREFERRED_TEXT_MODEL_PATTERNS: readonly RegExp[] = [
  /gemini.*flash/i,
  /claude.*sonnet/i,
  /gpt-5/i,
  /deepseek/i,
];

function parsePilotUrls(raw: string | undefined): string[] {
  return (raw ?? '')
    .split(',')
    .map((entry) => entry.trim().replace(/\/+$/, ''))
    .filter((entry) => /^https?:\/\//i.test(entry));
}

export function selectPilotTextModel(
  models: readonly PilotListedModel[],
  preferredModelId?: string,
): PilotListedModel | null {
  const valid = models.filter((m) => Boolean(m?.provider && m?.id));
  if (valid.length === 0) return null;
  const target = preferredModelId?.trim().toLowerCase();
  if (target) {
    const exact = valid.find(
      (m) => m.id.toLowerCase() === target || `${m.provider}/${m.id}`.toLowerCase() === target,
    );
    if (exact) return exact;
    const suffix = valid.find((m) => m.id.toLowerCase().endsWith(`/${target}`));
    if (suffix) return suffix;
  }
  for (const pattern of PREFERRED_TEXT_MODEL_PATTERNS) {
    const matched = valid.find((m) => pattern.test(m.id));
    if (matched) return matched;
  }
  return valid.find((m) => m.default === true) ?? valid[0];
}

/**
 * Extracts a top-level JSON object from plain JSON, fenced ```json blocks, or text with leading/trailing prose.
 */
export function extractJsonObjectFromText(rawText: string): Record<string, unknown> | null {
  const trimmed = rawText.trim();
  if (!trimmed) return null;

  const tryParse = (candidate: string): Record<string, unknown> | null => {
    try {
      const parsed = JSON.parse(candidate) as unknown;
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    } catch {
      // fail-open: candidate slice is not valid JSON; try fenced or brace-delimited fallback.
      return null;
    }
  };

  const direct = tryParse(trimmed);
  if (direct) return direct;

  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  if (fenced?.[1]) {
    const fromFence = tryParse(fenced[1].trim());
    if (fromFence) return fromFence;
  }

  const firstBrace = trimmed.indexOf('{');
  const lastBrace = trimmed.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    return tryParse(trimmed.slice(firstBrace, lastBrace + 1));
  }
  return null;
}

function cleanString(value: unknown, maxLen: number): string {
  return typeof value === 'string' ? value.trim().slice(0, maxLen) : '';
}

export function normalizeParsedDramaPlan(
  parsed: Record<string, unknown>,
  input: {
    readonly title: string;
    readonly config: WorkflowAppDramaAdConfig;
  },
  modelUsed?: string,
): WorkflowAppDramaPlan {
  const rawBeats = Array.isArray(parsed.beats) ? parsed.beats : [];
  if (rawBeats.length === 0) {
    throw new Error('LLM script planner returned no storyboard shots');
  }

  const maxShots = Math.max(1, Math.min(12, input.config.shotCount || 6));
  const beats: WorkflowAppPlanBeat[] = rawBeats.slice(0, maxShots).map((raw, idx) => {
    const item = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
    const rawDur = typeof item.durationSec === 'number' && Number.isFinite(item.durationSec) && item.durationSec > 0
      ? Math.round(item.durationSec)
      : input.config.shotDurationSec;
    const camera = cleanString(item.camera, 240) || `Shot ${idx + 1}`;
    const action = cleanString(item.action, 500) || cleanString(item.dialogue, 500) || `Shot ${idx + 1}`;
    const dialogue = cleanString(item.dialogue, 800);
    const visualPrompt =
      cleanString(item.visualPrompt, 2000) ||
      `${input.config.shotPromptPrefix}. ${camera}. ${action}`;
    return {
      index: idx + 1,
      durationSec: Math.max(3, Math.min(15, rawDur)),
      camera,
      action,
      dialogue,
      visualPrompt,
    };
  });

  const rawCharacters = Array.isArray(parsed.characters) ? parsed.characters : [];
  const characters: WorkflowAppPlanCharacter[] = rawCharacters
    .slice(0, 8)
    .map((raw) => {
      const item = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
      return {
        name: cleanString(item.name, 80),
        appearance: cleanString(item.appearance, 400),
        wardrobe: cleanString(item.wardrobe, 300),
      };
    })
    .filter((ch) => ch.name.length > 0 && (ch.appearance.length > 0 || ch.wardrobe.length > 0));

  if (characters.length === 0) {
    throw new Error('LLM script planner returned no character descriptions');
  }

  const title = cleanString(parsed.title, 200) || input.title;
  const visualStyle = cleanString(parsed.visualStyle, 400) || 'Cinematic 9:16 vertical short drama';
  const productProp = cleanString(parsed.productProp, 400) || undefined;
  const turnaroundPrompt = cleanString(parsed.turnaroundPrompt, 2400) || undefined;
  const continuityNote =
    cleanString(parsed.continuityNote, 600) ||
    `Cast: ${characters.map((c) => `${c.name}(${[c.appearance, c.wardrobe].filter(Boolean).join('; ')})`).join('; ')}`;
  const lockedKeywords = Array.isArray(parsed.lockedKeywords)
    ? parsed.lockedKeywords
        .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
        .map((item) => item.trim().slice(0, 60))
        .slice(0, 8)
    : [];
  const rawSrt = rawBeats.length <= maxShots && typeof parsed.srt === 'string' ? parsed.srt.trim() : '';

  return {
    title,
    visualStyle,
    continuityNote,
    ...(productProp ? { productProp } : {}),
    ...(turnaroundPrompt ? { turnaroundPrompt } : {}),
    ...(lockedKeywords.length > 0 ? { lockedKeywords } : {}),
    ...(modelUsed ? { modelUsed } : {}),
    characters,
    beats,
    srt: rawSrt || buildSrtFromBeats(beats),
  };
}

function buildDramaPlannerUserPrompt(input: WorkflowAppLlmPlanInput): string {
  const shotCount = Math.max(1, Math.min(12, input.config.shotCount || 6));
  const shotDurationSec = Math.max(4, Math.min(15, input.config.shotDurationSec || 5));
  return [
    'Analyze the following short-drama script and return ONLY one valid JSON object matching the schema below (no markdown fences, no commentary).',
    '',
    `Title: ${input.title}`,
    `Target shots: ${shotCount} vertical (${input.config.aspectRatio}) shots, ~${shotDurationSec}s each`,
    ...(input.adaptationNote?.trim() ? [`User adaptation requirement: ${input.adaptationNote.trim()}`] : []),
    '',
    'Original Script:',
    input.script,
    '',
    'Required JSON schema:',
    JSON.stringify(
      {
        title: 'Short title matching the script',
        visualStyle: 'Art style & lighting strictly faithful to the script genre (e.g. fairy tale, costume drama, anime, modern comedy, sci-fi)',
        continuityNote: 'Concise cast & visual direction summary in the same language as the script',
        productProp: 'Visual description of the actual promoted product/app ONLY if mentioned in script (e.g. smartphone showing an orange reading app); otherwise empty string',
        lockedKeywords: ['Exact brand names, promo phrases, or prices from the script'],
        characters: [
          {
            name: 'Short character name ONLY (e.g. Grandmother, Big Bad Wolf, Little Red Riding Hood — NEVER put action clauses like "Grandmother said to Big Bad Wolf" as a name; keep names in the script language)',
            appearance: 'Specific species/age/face/hair/fur/expression matching the script',
            wardrobe: 'Specific costume/outfit matching the script genre',
          },
        ],
        turnaroundPrompt:
          'One rich English visual prompt for a 3:2 character turnaround & cast reference sheet depicting EVERY main character from the script in full-body clear studio/storybook neutral backdrop views (front/side/back or clear ensemble lineup), matching visualStyle and optional productProp. Do NOT invent unrelated clothing or skincare/cosmetic jars. Strictly NO speech bubbles, NO captions, NO Chinese or English text labels, NO watermarks.',
        beats: [
          {
            index: 1,
            durationSec: shotDurationSec,
            camera: 'Camera framing and movement',
            action: 'Concrete character action and facial expression',
            dialogue: 'Exact verbatim dialogue line(s) from the original script without altering words or numbers',
            visualPrompt:
              'Rich English video generation prompt describing the exact characters from the turnaround reference, their setting from the script, concrete actions, expressions, lighting, and motion. No speech bubbles or on-screen text.',
          },
        ],
      },
      null,
      2,
    ),
  ].join('\n');
}

function formatPilotFailureMessage(code: string | undefined, fallback: string): string {
  switch (code) {
    case 'quota_exceeded':
    case 'insufficient_balance':
      return 'Insufficient balance to analyze the script with LLM. Please top up credits and retry.';
    case 'model_not_entitled':
      return 'Current workspace plan does not include an eligible text LLM model for script planning.';
    case 'unauthorized':
    case 'workspace_forbidden':
    case 'ticket_expired':
      return 'Workspace authorization failed while calling text LLM for script planning.';
    case 'rate_limited':
      return 'Text LLM is temporarily rate-limited. Please retry in a moment.';
    default:
      return fallback;
  }
}

async function resolveAmrIdentityForActor(
  amrPilotAuth: Pick<AmrPilotAuthClient, 'resolveIdentity'>,
  actor: AuthContext | undefined,
): Promise<{ actor: string; workspace: string }> {
  if (!actor) {
    throw new Error('Missing authenticated user context for user-billed LLM script planning');
  }
  if (actor.appUserId && actor.externalWorkspaceId) {
    return { actor: actor.appUserId, workspace: actor.externalWorkspaceId };
  }
  const authSubject = actor.authUserId ?? actor.userId;
  const resolved = await amrPilotAuth.resolveIdentity(authSubject);
  return {
    actor: resolved.actor,
    workspace: actor.externalWorkspaceId ?? resolved.workspace,
  };
}

/**
 * User-billed text LLM planner backed by the existing AMR Pilot HTTP API (`PILOT_URLS` +
 * `amrPilotAuth.issuePilotGrant`). Every script breakdown charges the submitting user's own
 * AMR workspace and fails loudly rather than silently substituting hardcoded fallback casts.
 */
export function createPilotWorkflowAppLlmPort(deps: PilotWorkflowAppLlmDeps): WorkflowAppLlmPort | undefined {
  const pilotUrls = parsePilotUrls(deps.config.PILOT_URLS);
  const amrPilotAuth = deps.amrPilotAuth ?? amrPilotAuthFromConfig(deps.config, deps.fetchImpl);
  if (pilotUrls.length === 0 || !amrPilotAuth) {
    return undefined;
  }

  const fetchImpl = deps.fetchImpl ?? fetch;
  const pollInitialMs = deps.pollInitialMs ?? 400;
  const pollMaxMs = deps.pollMaxMs ?? 2_000;
  const heartbeatIntervalMs = deps.heartbeatIntervalMs ?? 5_000;
  const timeoutMs = deps.timeoutMs ?? 90_000;

  async function cancelPilotTurn(baseUrl: string, sessionId: string, token: string, requestId: string): Promise<void> {
    await pilotJson(baseUrl, `/v1/sessions/${encodeURIComponent(sessionId)}/cancel`, token, {
      method: 'POST',
      body: { requestId: `${requestId}_c`.slice(0, 120) },
      timeoutMs: 5_000,
    }).catch((error) => {
      // fail-open: best-effort Pilot turn cancellation when run is cancelled, lease is lost, or planning times out.
      deps.logger?.warn('Failed to cancel in-flight workflow-app Pilot turn', {
        requestId,
        sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
    });
  }

  async function pilotJson<T>(
    baseUrl: string,
    path: string,
    token: string,
    init?: { method?: 'GET' | 'POST'; body?: Record<string, unknown>; timeoutMs?: number },
  ): Promise<T> {
    const response = await fetchImpl(`${baseUrl}${path}`, {
      method: init?.method ?? (init?.body ? 'POST' : 'GET'),
      redirect: 'error',
      signal: AbortSignal.timeout(init?.timeoutMs ?? 20_000),
      headers: {
        authorization: `Bearer ${token}`,
        ...(init?.body ? { 'content-type': 'application/json' } : {}),
      },
      ...(init?.body ? { body: JSON.stringify(init.body) } : {}),
    });
    const parsed = (await response.json().catch(() => {
      // fail-open: non-JSON error responses fall back to the HTTP status error message below.
      return null;
    })) as Record<string, unknown> | null;
    if (!response.ok) {
      const errObj = parsed?.error && typeof parsed.error === 'object' ? (parsed.error as Record<string, unknown>) : null;
      const code = typeof errObj?.code === 'string' ? errObj.code : typeof parsed?.error === 'string' ? parsed.error : undefined;
      const rawMsg = typeof errObj?.message === 'string' ? errObj.message : `Pilot HTTP ${response.status}`;
      const err = new Error(formatPilotFailureMessage(response.status === 402 ? 'quota_exceeded' : code, rawMsg)) as Error & {
        status?: number;
        code?: string;
      };
      err.status = response.status;
      err.code = response.status === 402 ? 'quota_exceeded' : code;
      throw err;
    }
    return (parsed ?? {}) as T;
  }

  return {
    async planDramaAd(input) {
      const identity = await resolveAmrIdentityForActor(amrPilotAuth, input.actor);
      let grant: AmrPilotGrant | null = null;
      try {
        grant = await amrPilotAuth.issuePilotGrant(identity);
        const token = grant.token;

        let activeBaseUrl = pilotUrls[0];
        let modelList: { models?: PilotListedModel[] } | null = null;
        let lastErr: unknown;
        for (const candidateUrl of pilotUrls) {
          try {
            modelList = await pilotJson<{ models?: PilotListedModel[] }>(candidateUrl, '/v1/models', token);
            activeBaseUrl = candidateUrl;
            break;
          } catch (error) {
            lastErr = error;
            const status = (error as { status?: number })?.status;
            if (status !== undefined && status < 500) throw error;
          }
        }
        if (!modelList) throw lastErr instanceof Error ? lastErr : new Error('Pilot model discovery unavailable');

        const selectedModel = selectPilotTextModel(modelList.models ?? [], input.config.llmModel);
        if (!selectedModel) {
          throw new Error('No entitled text LLM model is available in this workspace for script planning');
        }

        const sessionReqId = `${input.requestId}_s`.slice(0, 120);
        const turnReqId = `${input.requestId}_t`.slice(0, 120);
        const created = await pilotJson<{ sessionId?: string }>(activeBaseUrl, '/v1/sessions', token, {
          method: 'POST',
          body: {
            modelProvider: selectedModel.provider,
            modelId: selectedModel.id,
            instructions: input.config.systemPrompt,
            requestId: sessionReqId,
          },
        });
        const sessionId = created.sessionId;
        if (!sessionId) {
          throw new Error('Pilot did not return a sessionId for script planning');
        }

        await pilotJson<{ commandId?: string }>(
          activeBaseUrl,
          `/v1/sessions/${encodeURIComponent(sessionId)}/inputs`,
          token,
          {
            method: 'POST',
            body: {
              text: buildDramaPlannerUserPrompt(input),
              requestId: turnReqId,
              mediaPolicy: { version: 1, mode: 'forbid' },
            },
          },
        );

        const deadline = Date.now() + timeoutMs;
        let pollMs = pollInitialMs;
        let lastHeartbeat = Date.now();
        let consecutivePollErrors = 0;
        let turnSettled = false;
        try {
          for (;;) {
            if (Date.now() > deadline) {
              throw new Error('Script analysis timed out waiting for LLM response');
            }
            if (input.onHeartbeat && Date.now() - lastHeartbeat >= heartbeatIntervalMs) {
              const stillOwned = await input.onHeartbeat();
              lastHeartbeat = Date.now();
              if (stillOwned === false) {
                throw new WorkflowAppLeaseLostError();
              }
            }
            let status: {
              state?: string;
              reason?: string | null;
              error?: { code?: string; message?: string };
            };
            try {
              status = await pilotJson(
                activeBaseUrl,
                `/v1/sessions/${encodeURIComponent(sessionId)}/inputs?${new URLSearchParams({ requestId: turnReqId })}`,
                token,
              );
              consecutivePollErrors = 0;
            } catch (error) {
              const errStatus = (error as { status?: number })?.status;
              const retryable = errStatus === undefined || errStatus >= 500 || errStatus === 429;
              if (!retryable || ++consecutivePollErrors > 3) throw error;
              await delay(pollMs);
              pollMs = Math.min(pollMaxMs, Math.round(pollMs * 1.6));
              continue;
            }
            if (status.state === 'completed') {
              turnSettled = true;
              break;
            }
            if (status.state === 'failed' || status.state === 'cancelled') {
              turnSettled = true;
              const failureCode = status.error?.code ?? status.reason ?? undefined;
              throw new Error(
                formatPilotFailureMessage(
                  failureCode,
                  status.error?.message || status.reason || `Script analysis ${status.state}`,
                ),
              );
            }
            if (status.state !== 'queued' && status.state !== 'processing') {
              throw new Error(`Script analysis returned unexpected state: ${String(status.state ?? 'unknown')}`);
            }
            await delay(pollMs);
            pollMs = Math.min(pollMaxMs, Math.round(pollMs * 1.6));
          }
        } catch (error) {
          if (!turnSettled) {
            await cancelPilotTurn(activeBaseUrl, sessionId, token, input.requestId);
          }
          throw error;
        }

        const history = await pilotJson<{ items?: PilotHistoryItem[] }>(
          activeBaseUrl,
          `/v1/sessions/${encodeURIComponent(sessionId)}/history?limit=50`,
          token,
        );
        const assistantTexts = (history.items ?? [])
          .filter((item) => item.type === 'assistant' && typeof item.text === 'string' && item.text.trim().length > 0)
          .map((item) => item.text!.trim());
        const rawText = assistantTexts[assistantTexts.length - 1];
        if (!rawText) {
          throw new Error('LLM script planner returned an empty response');
        }
        const parsedJson = extractJsonObjectFromText(rawText);
        if (!parsedJson) {
          deps.logger?.warn('Pilot LLM returned non-JSON storyboard response', {
            requestId: input.requestId,
            model: `${selectedModel.provider}/${selectedModel.id}`,
            preview: rawText.slice(0, 200),
          });
          throw new Error('LLM script planner returned invalid JSON storyboard output');
        }

        return normalizeParsedDramaPlan(
          parsedJson,
          { title: input.title, config: input.config },
          `${selectedModel.provider}/${selectedModel.id}`,
        );
      } finally {
        if (grant) {
          await amrPilotAuth.revokePilotGrant(grant).catch((error) => {
            // fail-open: grant is short-lived and revoking is best-effort cleanup after turn completion.
            deps.logger?.warn('Failed to revoke temporary workflow-app Pilot grant', {
              requestId: input.requestId,
              error: error instanceof Error ? error.message : String(error),
            });
          });
        }
      }
    },
  };
}
