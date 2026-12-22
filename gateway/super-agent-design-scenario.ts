import { isDesignScenario } from '../shared/design-project.ts';
import type { DesignScenarioTelemetry } from '../tracking/tool-field-enums.ts';

interface MinimalChatArtifact {
  readonly kind: string;
  readonly projectId?: string;
  readonly scenario?: string;
  readonly createdAt?: number;
}

interface MinimalChatMessage {
  readonly id: string;
  readonly role: string;
  readonly text?: string;
  readonly trackingTurnId?: string;
  readonly createdAt?: number;
}

const NON_DESIGN_SCENES = new Set(['game', 'video', 'motion', 'audio', 'coding', 'research']);

function isPrimaryWorkArtifact(artifact: MinimalChatArtifact): boolean {
  return artifact.kind === 'game-project'
    || artifact.kind === 'motion-project'
    || artifact.kind === 'design-project';
}

function isDesignStudioImagePrompt(userText: string | undefined, intentOrScene: string | undefined): boolean {
  const trimmed = (userText ?? '').trim();
  if (!/^\[Mode:\s*Design Studio\b/i.test(trimmed)) return false;
  return intentOrScene === 'image' || /\bFormat:\s*Image\b/i.test(trimmed);
}

async function safeLookupScenario(
  input: {
    readonly lookupStoredScenario?: (projectId: string) => Promise<string | undefined>;
    readonly lookupStoredProject?: (projectId: string) => Promise<{ readonly scenario?: string } | undefined>;
  },
  projectId: string | undefined,
): Promise<string | undefined> {
  if (!projectId) return undefined;
  try {
    if (input.lookupStoredScenario) return await input.lookupStoredScenario(projectId);
    if (input.lookupStoredProject) return (await input.lookupStoredProject(projectId))?.scenario;
    return undefined;
  } catch {
    // fail-open: deleted or unreadable design project falls back to artifact or prompt telemetry
    return undefined;
  }
}

/**
 * Resolves `design_scenario` for `super_agent_turn_result` without leaking a stale
 * Design project scenario into later non-design turns (such as Game or Motion turns).
 */
export async function resolveSuperAgentTurnDesignScenario(input: {
  readonly touchedDesignIds?: Iterable<string>;
  readonly artifacts: readonly MinimalChatArtifact[];
  readonly messages: readonly MinimalChatMessage[];
  readonly turnUserMessageId?: string;
  readonly safeIntent?: string;
  readonly lookupStoredScenario?: (projectId: string) => Promise<string | undefined>;
  readonly lookupStoredProject?: (projectId: string) => Promise<{ readonly scenario?: string } | undefined>;
}): Promise<{ design_scenario?: DesignScenarioTelemetry }> {
  const touched = input.touchedDesignIds ? [...input.touchedDesignIds] : [];
  const latestTouchedDesignId = touched.at(-1);

  if (latestTouchedDesignId) {
    const matched = [...input.artifacts]
      .reverse()
      .find(a => a.kind === 'design-project' && a.projectId === latestTouchedDesignId);
    const scenario = matched?.scenario ?? (await safeLookupScenario(input, latestTouchedDesignId));
    if (isDesignScenario(scenario)) return { design_scenario: scenario };
  }

  if (input.safeIntent && NON_DESIGN_SCENES.has(input.safeIntent)) {
    return {};
  }

  const turnUserMsg = input.turnUserMessageId
    ? input.messages.find(m => m.id === input.turnUserMessageId)
    : [...input.messages].reverse().find(m => m.role === 'user');

  if (isDesignStudioImagePrompt(turnUserMsg?.text, input.safeIntent)) {
    return { design_scenario: 'image' };
  }

  const latestPrimary = [...input.artifacts].reverse().find(isPrimaryWorkArtifact);
  if (latestPrimary?.kind === 'design-project') {
    const scenario = latestPrimary.scenario ?? (await safeLookupScenario(input, latestPrimary.projectId));
    if (isDesignScenario(scenario)) return { design_scenario: scenario };
  }

  return {};
}

/**
 * Scopes `super_agent_turn_feedback.design_scenario` to the rated turn rather than
 * blindly reading the chat's first user message or newest historical design artifact.
 */
export function resolveSuperAgentFeedbackDesignScenario(input: {
  readonly rawTurnId: string;
  readonly messages?: readonly MinimalChatMessage[];
  readonly artifacts?: readonly MinimalChatArtifact[];
  readonly activeTurnUserMessageId?: string;
  readonly inferredScene?: string;
  readonly safeIntent?: string;
}): { design_scenario?: DesignScenarioTelemetry } {
  if (input.inferredScene && NON_DESIGN_SCENES.has(input.inferredScene)) {
    return {};
  }

  const messages = input.messages ?? [];
  const artifacts = input.artifacts ?? [];
  const trimmedId = input.rawTurnId.trim();

  let ratedUserIdx = -1;
  if (trimmedId) {
    const exactIdx = messages.findIndex(
      m => m.id === trimmedId || (m.trackingTurnId && m.trackingTurnId === trimmedId),
    );
    if (exactIdx >= 0) {
      for (let i = exactIdx; i >= 0; i -= 1) {
        if (messages[i]?.role === 'user') {
          ratedUserIdx = i;
          break;
        }
      }
    }
  }
  if (ratedUserIdx < 0 && input.activeTurnUserMessageId) {
    ratedUserIdx = messages.findIndex(m => m.id === input.activeTurnUserMessageId);
  }
  if (ratedUserIdx < 0) {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      if (messages[i]?.role === 'user') {
        ratedUserIdx = i;
        break;
      }
    }
  }

  const ratedUserMsg = ratedUserIdx >= 0 ? messages[ratedUserIdx] : undefined;
  let nextUserCreatedAt: number | undefined;
  if (ratedUserIdx >= 0) {
    for (let i = ratedUserIdx + 1; i < messages.length; i += 1) {
      if (messages[i]?.role === 'user' && typeof messages[i]?.createdAt === 'number') {
        nextUserCreatedAt = messages[i]!.createdAt;
        break;
      }
    }
  }

  if (isDesignStudioImagePrompt(ratedUserMsg?.text, input.inferredScene ?? input.safeIntent)) {
    return { design_scenario: 'image' };
  }

  const scopedArtifacts = nextUserCreatedAt !== undefined
    ? artifacts.filter(a => typeof a.createdAt !== 'number' || a.createdAt < nextUserCreatedAt)
    : artifacts;
  const latestPrimary = [...scopedArtifacts].reverse().find(isPrimaryWorkArtifact);
  if (latestPrimary?.kind === 'design-project' && isDesignScenario(latestPrimary.scenario)) {
    return { design_scenario: latestPrimary.scenario };
  }

  return {};
}
