import { isDesignScenario } from '../../../shared/design-project';
import type { SuperAgentDesignModuleId } from '../../../shared/super-agent';
import { DEFAULT_MODE_COMPOSER_OPTIONS, designScenarioOptionsPatch, type ModeComposerOptions } from './ModeComposerControls';
import type { SuperAgentCreationModeId } from './ModeResourceShowcase';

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
