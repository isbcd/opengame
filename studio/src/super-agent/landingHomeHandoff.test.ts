// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from 'vitest';
import {
  LANDING_HOME_HANDOFF_POINTER_KEY,
  buildLandingHomeHandoffPayload,
  clearLandingHomeHandoffPointer,
  peekLandingHomeHandoffId,
} from './landingHomeHandoff';
import { withoutSuperAgentPromptLink } from './superAgentPromptLink';
import { safeSessionStorage } from '../utils/safeStorage';

describe('landingHomeHandoff', () => {
  afterEach(() => {
    clearLandingHomeHandoffPointer();
  });

  it('reads handoff ID from URL query or same-tab sessionStorage pointer and ignores expired pointers', () => {
    expect(peekLandingHomeHandoffId('?home_handoff=abc-123&auto_send=1')).toBe('abc-123');

    safeSessionStorage()!.setItem(
      LANDING_HOME_HANDOFF_POINTER_KEY,
      JSON.stringify({ id: 'ptr-456', createdAt: Date.now() }),
    );
    expect(peekLandingHomeHandoffId('')).toBe('ptr-456');

    safeSessionStorage()!.setItem(
      LANDING_HOME_HANDOFF_POINTER_KEY,
      JSON.stringify({ id: 'expired-789', createdAt: Date.now() - 20 * 60 * 1000 }),
    );
    expect(peekLandingHomeHandoffId('')).toBeNull();
    expect(safeSessionStorage()!.getItem(LANDING_HOME_HANDOFF_POINTER_KEY)).toBeNull();
  });

  it('builds an autoSend SuperAgentHandoffPayload carrying model, media parameters, and uploaded attachments', () => {
    const payload = buildLandingHomeHandoffPayload(
      {
        id: 'handoff-uuid-1',
        prompt: '给我生成一个圣诞节礼物卡片',
        studio: 'video',
        mode: 'media',
        model: 'seedance-2-5',
        media: { ratio: '16:9', duration: '10s', resolution: '1080p' },
        files: [],
      },
      [
        {
          id: 'upload-1',
          kind: 'file',
          title: 'gift-card.png',
        },
      ],
    );

    expect(payload.autoSend).toBe(true);
    expect(payload.newChat).toBe(true);
    expect(payload.requestId).toBe('handoff-uuid-1');
    expect(payload.prompt).toBe('给我生成一个圣诞节礼物卡片');
    expect(payload.mode).toBe('media');
    expect(payload.attachments).toHaveLength(1);
    expect(payload.attachments?.[0]?.title).toBe('gift-card.png');
    expect(payload.contextTags?.map(tag => `${tag.optionKey}:${tag.label}`)).toEqual([
      'model:doubao-seedance-2-5-260628',
      'ratio:16:9',
      'duration:10s',
      'resolution:1080p',
    ]);
    expect(payload.hiddenInstructions).toContain('Preferred model selected on landing page: doubao-seedance-2-5-260628');
    expect(payload.hiddenInstructions).toContain('Aspect ratio: 16:9');
    expect(payload.hiddenInstructions).toContain('Duration: 10s');
    expect(payload.hiddenInstructions).toContain('Resolution: 1080p');
  });

  it('strips one-shot landing home handoff query parameters from the Studio URL while keeping unrelated params', () => {
    const cleaned = withoutSuperAgentPromptLink(
      'https://open-design.ai/studio/agent?new_session=1&auto_send=1&source=landing_home&home_handoff=id-1&mode=media&model=seedance-2.6&ratio=16:9&duration=10s&prompt=hello&utm_source=kol',
    );
    expect(cleaned).toBe('/studio/agent?utm_source=kol');
  });
});
