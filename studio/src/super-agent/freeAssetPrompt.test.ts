import { describe, expect, it, vi } from 'vitest';
import {
  appendFreeAssetPromptToSnapshot,
  removeFreeAssetPromptFromSnapshot,
  toggleFreeGameAssetSelection,
  type FreeGameAssetSummary,
} from './freeAssetPrompt';
import { getFollowUpPlaceholders } from './followUpPlaceholders';
import { ensureLocaleNamespaces, translate } from '../i18n/messages';
import type { ComposerSnapshot } from './ConversationPromptEditor';

const knight: FreeGameAssetSummary = {
  id: 'opengame-kits:characters/knight',
  title: 'Knight',
  category: 'characters',
  thumbnailUrl: '/thumb/knight.png',
};

const sword: FreeGameAssetSummary = {
  id: 'opengame-kits:weapons/sword',
  title: 'Sword',
  category: 'weapons',
  thumbnailUrl: '/thumb/sword.png',
};

const knightPrompt = 'Make a 3D game with the built-in prop “Knight” (opengame-kits:characters/knight).';
const swordPrompt = 'Make a 3D game with the built-in prop “Sword” (opengame-kits:weapons/sword).';

describe('freeAssetPrompt', () => {
  it('passes only the new prompt delta without duplicating existing manual draft text', () => {
    const onToggleAttachment = vi.fn(() => true);
    const onPickPrompt = vi.fn();
    const onApplyTemplate = vi.fn();
    const onFocusComposer = vi.fn();

    toggleFreeGameAssetSelection({
      prompt: knightPrompt,
      asset: knight,
      composerText: 'make a game',
      onToggleAttachment,
      onPickPrompt,
      onApplyTemplate,
      onFocusComposer,
    });

    expect(onPickPrompt).toHaveBeenCalledTimes(1);
    expect(onPickPrompt).toHaveBeenCalledWith(knightPrompt, {
      optionsPatch: { gameTemplate: null },
      promptMode: 'append',
      assetId: knight.id,
    });
    expect(onPickPrompt.mock.calls[0][0]).not.toContain('make a game');
    expect(onApplyTemplate).toHaveBeenCalledTimes(1);
    expect(onFocusComposer).toHaveBeenCalledTimes(1);
  });

  it('appends and removes free-asset prompts cleanly while preserving manual draft and other selected assets', () => {
    const initial: ComposerSnapshot = {
      text: 'make a game',
      segments: [{ type: 'text', text: 'make a game' }],
      mentions: [],
    };

    const withKnight = appendFreeAssetPromptToSnapshot(initial, knightPrompt, knight.id);
    expect(withKnight.text).toBe(`make a game\n${knightPrompt}`);

    // Re-appending the same asset does not duplicate it.
    const dupCheck = appendFreeAssetPromptToSnapshot(withKnight, knightPrompt, knight.id);
    expect(dupCheck.text).toBe(withKnight.text);

    // Adding a second asset appends cleanly on a new line.
    const withBoth = appendFreeAssetPromptToSnapshot(withKnight, swordPrompt, sword.id);
    expect(withBoth.text).toBe(`make a game\n${knightPrompt}\n${swordPrompt}`);

    // Deselecting the first asset strips only its prompt line.
    const afterRemovingKnight = removeFreeAssetPromptFromSnapshot(withBoth, knightPrompt, knight.id);
    expect(afterRemovingKnight.text).toBe(`make a game\n${swordPrompt}`);

    // Deselecting the second asset restores the original manual draft.
    const afterRemovingSword = removeFreeAssetPromptFromSnapshot(afterRemovingKnight, swordPrompt, sword.id);
    expect(afterRemovingSword.text).toBe('make a game');
  });

  it('signals prompt removal when deselecting a free 3D asset', () => {
    const onToggleAttachment = vi.fn(() => false);
    const onPickPrompt = vi.fn();
    const onApplyTemplate = vi.fn();

    toggleFreeGameAssetSelection({
      prompt: knightPrompt,
      asset: knight,
      composerText: `make a game\n${knightPrompt}`,
      onToggleAttachment,
      onPickPrompt,
      onApplyTemplate,
    });

    expect(onPickPrompt).toHaveBeenCalledWith(knightPrompt, {
      promptMode: 'remove',
      assetId: knight.id,
    });
    expect(onApplyTemplate).not.toHaveBeenCalled();
  });

  it('does not delete unrelated draft lines that mention an asset id', () => {
    const manualText = `make a game\nKeep ${knight.id} in this note`;
    const manual: ComposerSnapshot = {
      text: manualText,
      segments: [{ type: 'text', text: manualText }],
      mentions: [],
    };

    expect(removeFreeAssetPromptFromSnapshot(manual, knightPrompt, knight.id)).toBe(manual);

    const onToggleAttachment = vi.fn(() => false);
    const onPickPrompt = vi.fn();
    toggleFreeGameAssetSelection({
      prompt: knightPrompt,
      asset: knight,
      composerText: manualText,
      onToggleAttachment,
      onPickPrompt,
      onApplyTemplate: vi.fn(),
    });

    expect(onPickPrompt).not.toHaveBeenCalled();
  });

  it('preserves paragraph breaks around mentions when removing a prompt line', () => {
    const snapshot: ComposerSnapshot = {
      text: `@Knight\nmake a game\n${knightPrompt}`,
      segments: [
        { type: 'mention', attachmentKey: 'asset:note-1', label: 'Knight', kind: 'asset' },
        { type: 'text', text: `\nmake a game\n${knightPrompt}` },
      ],
      mentions: [{ id: 'note-1', kind: 'asset', title: 'Knight' }],
    };

    const result = removeFreeAssetPromptFromSnapshot(snapshot, knightPrompt, knight.id);

    expect(result.text).toBe('@Knight\nmake a game');
    expect(result.segments).toEqual([
      { type: 'mention', attachmentKey: 'asset:note-1', label: 'Knight', kind: 'asset' },
      { type: 'text', text: '\nmake a game' },
    ]);
  });

  it('localizes follow-up placeholders in non-English locales', async () => {
    await ensureLocaleNamespaces('ja', ['core', 'super-agent']);
    const jaPlaceholders = getFollowUpPlaceholders('design', (msg, vals, ctx) => translate('ja', msg, vals, ctx));
    expect(jaPlaceholders[0]).not.toBe('Find reference visuals or color palettes for this design…');
  });
});
