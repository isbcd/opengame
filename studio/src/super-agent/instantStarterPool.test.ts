import { describe, expect, it } from 'vitest';
import { NON_ENGLISH_LOCALES } from '../i18n/manifest';
import { translate } from '../i18n/messages';
import { bundledGames } from '../motion/game/gameCatalog';
import {
  buildInstantStarterArtifact,
  buildInstantStarterChatSnapshot,
  isInstantStarterChat,
  resolveInstantStarterHandoff,
  resolveInstantStarterMatch,
} from './instantStarterPool';
import {
  getHomePlaceholderPrompts,
  getMotionPlaceholderPrompts,
  getStudioRandomInspirations,
} from './studioPromptStarters';

describe('instantStarterPool', () => {
  it('resolves all 9 Creation Home placeholders across English and all non-English locales', () => {
    for (const locale of ['en', ...NON_ENGLISH_LOCALES]) {
      const tr = (key: string) => translate(locale, key);
      const prompts = getHomePlaceholderPrompts(locale, tr);
      expect(prompts).toHaveLength(9);
      for (const prompt of prompts) {
        const match = resolveInstantStarterMatch({
          text: prompt,
          studio: 'default',
          locale,
          translateFn: tr,
        });
        expect(match, `${locale} placeholder: ${prompt}`).not.toBeNull();
      }
    }
  });

  it('resolves all 10 Creation Home random inspirations and top studio inspirations to real templates or Layer-A text', () => {
    const bundledIds = new Set(bundledGames.map(game => game.id));

    for (const locale of ['en', 'zh-CN']) {
      const tr = (key: string) => translate(locale, key);
      const homeInspirations = getStudioRandomInspirations('default', locale, tr);
      expect(homeInspirations).toHaveLength(10);
      for (const prompt of homeInspirations) {
        const match = resolveInstantStarterMatch({ text: prompt, studio: 'default', locale, translateFn: tr });
        expect(match, `default random inspiration (${locale}): ${prompt}`).not.toBeNull();
        if (match?.deliverable.kind === 'game') {
          expect(bundledIds.has(match.deliverable.gameId)).toBe(true);
        }
      }

      // Game Studio top 5 map 1:1 to real bundled playable games
      const gameInspirations = getStudioRandomInspirations('game', locale, tr);
      for (let i = 0; i < 5; i += 1) {
        const match = resolveInstantStarterMatch({ text: gameInspirations[i], studio: 'game', locale, translateFn: tr });
        expect(match?.deliverable.kind).toBe('game');
        if (match?.deliverable.kind === 'game') {
          expect(bundledIds.has(match.deliverable.gameId)).toBe(true);
        }
      }

      // Motion Studio all 3 placeholders + top 8 inspirations resolve to local MP4 starters
      const motionPh = getMotionPlaceholderPrompts(tr);
      for (const prompt of motionPh) {
        const match = resolveInstantStarterMatch({ text: prompt, studio: 'motion', locale, translateFn: tr });
        expect(match?.deliverable.kind).toBe('motion');
      }
      const motionInspirations = getStudioRandomInspirations('motion', locale, tr);
      for (let i = 0; i < 8; i += 1) {
        const match = resolveInstantStarterMatch({ text: motionInspirations[i], studio: 'motion', locale, translateFn: tr });
        expect(match?.deliverable.kind).toBe('motion');
      }

      // Design Studio top 5 resolve to real bundled Design HTML templates
      const designInspirations = getStudioRandomInspirations('design', locale, tr);
      for (let i = 0; i < 5; i += 1) {
        const match = resolveInstantStarterMatch({ text: designInspirations[i], studio: 'design', locale, translateFn: tr });
        expect(match?.deliverable.kind).toBe('design');
      }
    }
  });

  it('never matches modified prompts or unsupported media-only studios', () => {
    const tr = (key: string) => translate('zh-CN', key);
    const homeFirst = getHomePlaceholderPrompts('zh-CN', tr)[0];
    expect(
      resolveInstantStarterMatch({
        text: `${homeFirst}（改成我的咖啡品牌）`,
        studio: 'default',
        locale: 'zh-CN',
        translateFn: tr,
      }),
    ).toBeNull();

    const imgFirst = getStudioRandomInspirations('image', 'zh-CN', tr)[0];
    expect(
      resolveInstantStarterMatch({
        text: imgFirst,
        studio: 'image',
        locale: 'zh-CN',
        translateFn: tr,
      }),
    ).toBeNull();
  });

  it('builds valid Layer-B artifact + ChoiceCard chat snapshots and Layer-A handoffs', () => {
    const tr = (key: string) => translate('zh-CN', key);
    const deckPrompt = getHomePlaceholderPrompts('zh-CN', tr)[0];
    const deckMatch = resolveInstantStarterMatch({ text: deckPrompt, studio: 'default', locale: 'zh-CN', translateFn: tr })!;
    const artifact = buildInstantStarterArtifact(deckMatch, true, 1000);
    expect(artifact?.kind).toBe('design-project');
    expect(artifact?.url).toBe('/motion-api/design/catalog/templates/deck-swiss-international/preview/example.html');

    const chat = buildInstantStarterChatSnapshot({
      promptText: deckPrompt,
      match: deckMatch,
      phase: 'ready',
      locale: 'zh-CN',
      isGuest: true,
      now: 1000,
      artifact,
    });
    expect(isInstantStarterChat(chat)).toBe(true);
    expect(chat.artifacts).toHaveLength(1);
    const assistantMsg = chat.messages.find(m => m.role === 'assistant');
    expect(assistantMsg?.choiceCard?.defaultActionLabel).toContain('登录');

    const handoff = resolveInstantStarterHandoff({
      match: deckMatch,
      isZh: true,
      choiceOptionId: 'customize_brand',
    });
    expect(handoff.modeId).toBe('design');
    expect(handoff.projectTemplate?.id).toBe('deck-swiss-international');

    // Layer A brainstorming starter
    const ideaPrompt = getHomePlaceholderPrompts('zh-CN', tr)[8];
    const ideaMatch = resolveInstantStarterMatch({ text: ideaPrompt, studio: 'default', locale: 'zh-CN', translateFn: tr })!;
    expect(ideaMatch.layer).toBe('A');
    const ideaHandoff = resolveInstantStarterHandoff({
      match: ideaMatch,
      isZh: true,
      choiceOptionId: 'idea_motion',
      variantIndex: 0,
    });
    expect(ideaHandoff.modeId).toBe('motion');
    expect(ideaHandoff.prompt.length).toBeGreaterThan(10);
  });
});
