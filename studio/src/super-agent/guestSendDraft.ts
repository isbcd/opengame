import type { GameCard } from '../../../shared/game-contract';
import type { SuperAgentResourceAttachment } from '../../../shared/super-agent';
import type { ModeComposerOptions } from './ModeComposerControls';
import type { SuperAgentCreationModeId } from './ModeResourceShowcase';

export const GUEST_SEND_DRAFT_KEY = 'om:sa-guest-send-draft';
export type GuestSendDraft = {
  text: string;
  example: boolean;
  gameTemplate: GameCard | null;
  designTemplate?: SuperAgentResourceAttachment;
  projectStarterId?: string;
  modeId?: SuperAgentCreationModeId | null;
  modeOptions?: ModeComposerOptions;
  appliedMoneyDefaultPortrait?: boolean;
  returnTo?: string;
  savedAt?: number;
};

// Only public template metadata belongs in the redirect backup, never private workspace resources.
export function guestDesignTemplate(item?: SuperAgentResourceAttachment): SuperAgentResourceAttachment | undefined {
  if (item?.kind !== 'design-template' || typeof item.id !== 'string' || !item.id || typeof item.title !== 'string') return;
  const { id, title, kind, scenario } = item;
  return { id, title, kind, scenario: typeof scenario === 'string' ? scenario : undefined };
}
