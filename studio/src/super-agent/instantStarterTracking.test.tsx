// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { safeSessionStorage } from '../utils/safeStorage';
import { NearScreenIntersectionObserver } from '../hooks/intersectionObserverTestUtils';
import { I18nProvider } from '../i18n/I18n';
import { subscribeEntitlementModal, type EntitlementModalRequest } from '../motion/entitlementModalBus';
import { ConversationStream } from './ConversationStream';
import {
  buildInstantStarterArtifact,
  buildInstantStarterChatSnapshot,
  resolveInstantStarterHandoff,
  resolveInstantStarterMatch,
  resolveInstantStarterTrackingMeta,
  type InstantStarterHandoff,
  type InstantStarterMatch,
  type InstantStarterRunOrigin,
} from './instantStarterPool';
import { getHomePlaceholderPrompts } from './studioPromptStarters';
import type { SuperAgentChat } from '../../../shared/super-agent';

const cloudState = vi.hoisted(() => ({ guest: true }));
vi.mock('../utils/cloudRuntime', async importOriginal => ({
  ...(await importOriginal<typeof import('../utils/cloudRuntime')>()),
  useIsKnownCloudGuest: () => cloudState.guest,
}));

const startAccountLogin = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock('../motion/accountLogin', () => ({ startAccountLogin }));

vi.mock('../motion/tracking', () => ({ trackMotion: vi.fn(async () => 'queued') }));
const trackV2ElementClicked = vi.hoisted(() => vi.fn(() => 'queued'));
const trackV2ElementViewed = vi.hoisted(() => vi.fn(() => 'queued'));
vi.mock('../motion/trackingV2', async importOriginal => ({
  ...(await importOriginal<typeof import('../motion/trackingV2')>()),
  trackV2ElementClicked,
  trackV2ElementViewed,
}));

let container: HTMLDivElement | null = null;
let root: Root | null = null;

const flush = async () => {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
};

beforeEach(() => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal('IntersectionObserver', NearScreenIntersectionObserver);
  cloudState.guest = true;
  startAccountLogin.mockClear();
  trackV2ElementClicked.mockClear();
  trackV2ElementViewed.mockClear();
  safeSessionStorage()?.clear();
  container = document.body.appendChild(document.createElement('div'));
  root = createRoot(container);
});

afterEach(() => {
  if (root) act(() => { root!.unmount(); });
  root = null;
  container?.remove();
  container = null;
  vi.unstubAllGlobals();
});

function renderStream(opts?: {
  chat?: SuperAgentChat | null;
  draftSeedText?: string;
  onRunInstantStarter?: (promptText: string, match: InstantStarterMatch, origin?: InstantStarterRunOrigin) => void;
  onResolveInstantHandoff?: (input: { choiceOptionId?: string; customFollowUpText?: string }) => InstantStarterHandoff | null;
  onHandoffInstantStarter?: (handoff: InstantStarterHandoff) => Promise<boolean>;
}) {
  const onSend = vi.fn(async () => true);
  const onRunInstantStarter = opts?.onRunInstantStarter ?? vi.fn();
  act(() => {
    root!.render(
      <I18nProvider initialLocale="en">
        <ConversationStream
          active
          chat={opts?.chat ?? null}
          requestedMode={null}
          requestedDesignModule={null}
          loading={false}
          loadFailed={false}
          sending={false}
          sidebarOpen={false}
          viewerOpen={false}
          counts={null}
          attachments={[]}
          {...(opts?.draftSeedText !== undefined ? { draftSeed: { id: 1, text: opts.draftSeedText } } : {})}
          agents={[]}
          selection={{ engine: 'codex', model: 'default', reasoning: 'default' }}
          permissionMode="auto"
          onRetryLoad={vi.fn()}
          onOpenSidebar={vi.fn()}
          onToggleViewer={vi.fn()}
          onRenameChat={vi.fn()}
          onChangeSelection={vi.fn()}
          onChangePermissionMode={vi.fn()}
          onSend={onSend}
          onRunInstantStarter={onRunInstantStarter}
          onResolveInstantHandoff={opts?.onResolveInstantHandoff}
          onHandoffInstantStarter={opts?.onHandoffInstantStarter}
          onStop={vi.fn()}
          onApprove={vi.fn()}
          onAttachmentsChange={vi.fn()}
          onOpenArtifactId={vi.fn()}
          onOpenFilePath={vi.fn()}
          onOpenWebUrl={vi.fn()}
          onCopyText={vi.fn()}
          onOpenAgentSettings={vi.fn()}
          onOpenMcp={vi.fn()}
          onError={vi.fn()}
        />
      </I18nProvider>,
    );
  });
  return { onSend, onRunInstantStarter };
}

describe('instant starter Tracking v2 funnel', () => {
  it('tracks placeholder exposure, random pick, and unmodified 0-token send with paired entry_id without firing sign_in', async () => {
    const onRunInstantStarter = vi.fn();
    renderStream({ onRunInstantStarter });
    await flush();

    // Stage 1: composer starter_prompt exposure emitted once
    expect(trackV2ElementViewed).toHaveBeenCalledWith(
      expect.objectContaining({
        page: 'home',
        area: 'composer',
        element: 'starter_prompt',
      }),
      expect.objectContaining({
        studio: 'super_agent',
        viewKey: 'composer_starter_prompt_default',
      }),
    );

    // Stage 1b: clicking Random inspiration emits random_inspiration with semantic option_value
    const randomBtn = [...container!.querySelectorAll<HTMLButtonElement>('button')].find(btn =>
      btn.textContent?.includes('Random inspiration'),
    )!;
    expect(randomBtn).toBeTruthy();
    await act(async () => { randomBtn.click(); });
    await flush();

    const randomCall = trackV2ElementClicked.mock.calls.find(
      ([props]) => (props as Record<string, unknown>).element === 'random_inspiration',
    );
    expect(randomCall).toBeTruthy();
    const randomProps = randomCall![0] as Record<string, unknown>;
    expect(randomProps.area).toBe('prompt_starters');
    expect(String(randomProps.option_value)).toMatch(/^(chat|demo)_[a-z0-9_]+$/);

    // Stage 2: guest submits unmodified random inspiration -> fires instant_starter_send + passes same entryId
    const sendBtn = container!.querySelector<HTMLButtonElement>('.om-sa-send-btn')!;
    expect(sendBtn.disabled).toBe(false);
    await act(async () => { sendBtn.click(); });
    await flush();

    expect(onRunInstantStarter).toHaveBeenCalledTimes(1);
    const [, matched, origin] = onRunInstantStarter.mock.calls[0] as [string, InstantStarterMatch, InstantStarterRunOrigin];
    expect(origin.entryId).toMatch(/^[0-9a-f-]{36}$/i);
    expect(origin.page).toBe('home');

    const sendCall = trackV2ElementClicked.mock.calls.find(
      ([props]) => (props as Record<string, unknown>).element === 'instant_starter_send',
    );
    expect(sendCall).toBeTruthy();
    expect(sendCall![0]).toMatchObject({
      page: 'home',
      area: 'prompt_starters',
      element: 'instant_starter_send',
      option_value: matched.id,
      entry_id: origin.entryId,
    });
    expect(startAccountLogin).not.toHaveBeenCalled();
    expect(
      trackV2ElementClicked.mock.calls.some(
        ([props]) => (props as Record<string, unknown>).element === 'sign_in',
      ),
    ).toBe(false);
  });

  it('tracks guest follow-up inside instant preview as instant_starter_customize ONCE with paired entry_id and no duplicate sign_in', async () => {
    const promptText = getHomePlaceholderPrompts('en')[0];
    const match = resolveInstantStarterMatch({ text: promptText, studio: 'default', locale: 'en' })!;
    const meta = resolveInstantStarterTrackingMeta(match);
    const artifact = buildInstantStarterArtifact(match, false, 1000);
    const previewChat = buildInstantStarterChatSnapshot({
      promptText,
      match,
      phase: 'ready',
      locale: 'en',
      isGuest: true,
      now: 1000,
      artifact,
    });
    const pairedEntryId = '11111111-2222-4333-8444-555555555555';
    const modalRequests: EntitlementModalRequest[] = [];
    const unsubscribe = subscribeEntitlementModal(req => modalRequests.push(req));

    try {
      renderStream({
        chat: previewChat,
        draftSeedText: 'Swap in my SaaS metrics',
        onResolveInstantHandoff: input => ({
          ...resolveInstantStarterHandoff({ match, isZh: false, ...input }),
          tracking: {
            ...meta,
            entryId: pairedEntryId,
            originPage: 'home',
          },
        }),
      });
      await flush();

      const sendBtn = container!.querySelector<HTMLButtonElement>('.om-sa-send-btn')!;
      await act(async () => { sendBtn.click(); });
      await flush();

      const customizeCalls = trackV2ElementClicked.mock.calls.filter(
        ([props]) => (props as Record<string, unknown>).element === 'instant_starter_customize',
      );
      expect(customizeCalls).toHaveLength(1);
      expect(customizeCalls[0]![0]).toEqual({
        page: 'home',
        area: 'chat_action_card',
        element: 'instant_starter_customize',
        option_value: 'home_x_pitch_deck_custom_followup',
        template_id: 'deck-swiss-international',
        hook_id: 'onboarding_signin',
        entry_id: pairedEntryId,
      });
      expect(customizeCalls[0]![1]).toEqual({
        studio: 'super_agent',
        workType: 'ppt',
      });
      // Must NOT double-report composer / sign_in for the same click
      expect(
        trackV2ElementClicked.mock.calls.filter(
          ([props]) => (props as Record<string, unknown>).element === 'sign_in',
        ),
      ).toHaveLength(0);
      // Must forward the exact paired entryId + templateId into EntitlementModal for AMR signin_finished attribution
      expect(modalRequests).toHaveLength(1);
      expect(modalRequests[0]).toMatchObject({
        mode: 'guest',
        hookId: 'studio_generate',
        entryId: pairedEntryId,
        attribution: {
          studioId: 'super_agent',
          templateId: 'deck-swiss-international',
        },
      });
    } finally {
      unsubscribe();
    }
  });
});
