import { isDesignScenario } from '../../../shared/design-project';
import type { LocalAgent } from '../../../shared/local-agents';
import { type SuperAgentArtifact, type SuperAgentDesignModuleId, type SuperAgentEngine, type SuperAgentResourceAttachment } from '../../../shared/super-agent';
import { type StudioPromptStarter } from './studioPromptStarters';
import { findStarterBundledGame } from '../motion/game/starterBundledGames';
import { type SuperAgentCreationModeId } from './ModeResourceShowcase';
import { DEFAULT_MODE_COMPOSER_OPTIONS, designScenarioOptionsPatch, type ModeComposerOptions } from './ModeComposerControls';

const PRIMARY_PROJECT_ARTIFACT_KINDS = new Set<SuperAgentArtifact['kind']>([
  'game-project',
  'design-project',
  'motion-project',
]);

/**
 * Selects the primary deliverable for follow-up composer copy.
 * Prioritizes primary project deliverables over supporting generated media,
 * falling back to media/other deliverables when no primary project exists.
 */
export function selectPrimaryDeliverableArtifact(
  artifacts: readonly SuperAgentArtifact[],
): SuperAgentArtifact | undefined {
  for (let i = artifacts.length - 1; i >= 0; i -= 1) {
    if (PRIMARY_PROJECT_ARTIFACT_KINDS.has(artifacts[i].kind)) {
      return artifacts[i];
    }
  }
  for (let i = artifacts.length - 1; i >= 0; i -= 1) {
    const kind = artifacts[i].kind;
    if (kind !== 'workspace-file' && kind !== 'web' && kind !== 'model-catalog') {
      return artifacts[i];
    }
  }
  return undefined;
}

export function resolveCreationModeEntry(
  mode: SuperAgentCreationModeId | null,
  designModule?: SuperAgentDesignModuleId | null,
): { modeId: SuperAgentCreationModeId | null; optionsPatch?: Partial<ModeComposerOptions> } {
  if (mode === 'design') {
    if (designModule && isDesignScenario(designModule)) {
      return { modeId: 'design', optionsPatch: designScenarioOptionsPatch(designModule) };
    }
    return { modeId: 'design', optionsPatch: { designFormat: 'image', imageScene: 'text-to-image' } };
  }
  if (mode === 'website') {
    return { modeId: 'design', optionsPatch: designScenarioOptionsPatch('prototype') };
  }
  if (mode === 'deck') {
    return { modeId: 'design', optionsPatch: designScenarioOptionsPatch('deck') };
  }
  if (mode === 'document') {
    return { modeId: 'design', optionsPatch: designScenarioOptionsPatch('document') };
  }
  if ((mode as string) === 'poster') {
    return { modeId: 'design', optionsPatch: designScenarioOptionsPatch('poster') };
  }
  if (mode === 'image') {
    return { modeId: 'design', optionsPatch: { designFormat: 'image', imageScene: 'text-to-image' } };
  }
  if (mode === 'motion') {
    return { modeId: 'motion', optionsPatch: { motionEngine: DEFAULT_MODE_COMPOSER_OPTIONS.motionEngine } };
  }
  if (mode === 'media') {
    return { modeId: 'media', optionsPatch: { mediaSubMode: DEFAULT_MODE_COMPOSER_OPTIONS.mediaSubMode } };
  }
  if (mode === 'audio') {
    return {
      modeId: 'audio',
      optionsPatch: {
        audioType: DEFAULT_MODE_COMPOSER_OPTIONS.audioType,
        audioModelId: DEFAULT_MODE_COMPOSER_OPTIONS.audioModelId,
      },
    };
  }
  return { modeId: mode };
}

// A Design project starts from one template. Keep independent files and references in order.
export function keepLatestDesignTemplate(items: SuperAgentResourceAttachment[]) {
  const latest = items.findLastIndex(item => item.kind === 'design-template');
  if (latest <= 0) return items;
  return items.filter((item, index) => item.kind !== 'design-template' || index === latest);
}

export function gameStarterOptions(card: StudioPromptStarter) {
  if (!card.gameTemplateId) return null;
  const game = findStarterBundledGame(card.gameTemplateId);
  if (!game) return null;
  return {
    gameTemplate: { ...game, cover: card.coverUrl || game.cover },
    gameGenre: game.genre,
    gameOrientation: game.orientation ?? 'portrait',
  } satisfies Partial<ModeComposerOptions>;
}

/**
 * True when the selected Agent runtime/engine is ready enough to pre-scaffold a workspace project
 * before starting Turn 1. When an engine is offline, uninstalled, or known signed-out, skip
 * pre-scaffolding so Studio does not create zombie empty drafts or emit false game_create_result events.
 */
export function canPreScaffoldForEngine(input: {
  runtimeOnline: boolean;
  agents: readonly Pick<LocalAgent, 'id' | 'installed' | 'auth'>[];
  engine: SuperAgentEngine;
}): boolean {
  if (!input.runtimeOnline) return false;
  if (input.agents.length === 0) return true;
  const selected = input.agents.find(item => item.id === input.engine);
  if (!selected) return false;
  if (!selected.installed) return false;
  if (selected.auth === 'signed-out') return false;
  return true;
}

const ZH_NO_CREATE_VERB = '(?:创建|新建|生成|建立|建|修改|改动|编辑)';
const ZH_NO_CREATE_QUALIFIER = '(?:任何|一个|个|空白|空|新的|新)';
const EN_NO_CREATE_VERB = '(?:create|creating|scaffold|scaffolding|make|making|build|building|modify|modifying|edit|editing)';
const EXPLICIT_NO_CREATE_ADVISORY_RE = new RegExp(
  [
    `(?:不要|别|勿|无需|不用|暂不|先不|先别|请勿)\\s*${ZH_NO_CREATE_VERB}(?:\\s*(?:或|或者|和|与|、|以及|并)\\s*${ZH_NO_CREATE_VERB})*\\s*(?:${ZH_NO_CREATE_QUALIFIER}\\s*)*(?:游戏|项目|工程|草稿|文件|模板|代码)`,
    '(?:只|仅|只要|只需|仅仅)\\s*(?:给|提供|要|做|回答|聊聊?)\\s*(?:建议|方案|思路|咨询|问答|分析|对比|选项)',
    `(?:do\\s+not|don['’]t|never|without)\\s+${EN_NO_CREATE_VERB}(?:\\s*(?:or|and|\\/)\\s*${EN_NO_CREATE_VERB})*\\s+(?:(?:a|an|any|the|new|empty|blank)\\s+)*(?:game|project|draft|repo|files?|code)\\b`,
    '\\badvice\\s+only\\b',
    '\\b(?:only|just)\\s+(?:give|provide|share)\\s+(?:advice|suggestions?|recommendations?|options?)\\b',
  ].join('|'),
  'i',
);

/**
 * True when the user's prompt explicitly asks for advice/Q&A only or explicitly instructs the
 * Agent not to create or modify a project. In that case Studio must never pre-scaffold a draft
 * or template copy before Turn 1.
 */
export function isExplicitNoCreateAdvisoryPrompt(text: string | null | undefined): boolean {
  const trimmed = typeof text === 'string' ? text.trim() : '';
  if (!trimmed) return false;
  return EXPLICIT_NO_CREATE_ADVISORY_RE.test(trimmed);
}
