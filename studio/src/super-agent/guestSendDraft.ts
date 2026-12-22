import type { GuestDraftReturn } from '../utils/guestSendDraftSession';
import type { GameCard } from '../../../shared/game-contract';
import type { SuperAgentResourceAttachment } from '../../../shared/super-agent';
import type { ModeComposerOptions } from './ModeComposerControls';
import type { SuperAgentCreationModeId } from './ModeResourceShowcase';

export { CARRY_GUEST_SEND_DRAFT_KEY as GUEST_SEND_DRAFT_KEY } from '../../../shared/draft-carry';
export type GuestSendDraft = GuestDraftReturn & {
  example: boolean;
  gameTemplate: GameCard | null;
  designTemplate?: SuperAgentResourceAttachment;
  projectStarterId?: string;
  modeId?: SuperAgentCreationModeId | null;
  modeOptions?: ModeComposerOptions;
  appliedMoneyDefaultPortrait?: boolean;
};

// Only public template metadata belongs in the redirect backup, never private workspace resources.
export function guestDesignTemplate(item?: SuperAgentResourceAttachment): SuperAgentResourceAttachment | undefined {
  if (item?.kind !== 'design-template' || typeof item.id !== 'string' || !item.id || typeof item.title !== 'string') return;
  const { id, title, kind, scenario } = item;
  return { id, title, kind, scenario: typeof scenario === 'string' ? scenario : undefined };
}
