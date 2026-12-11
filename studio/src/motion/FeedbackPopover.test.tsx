// @vitest-environment jsdom
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AccountSummary } from '../../../shared/provider-directory';
import { I18nProvider, languages } from '../i18n/I18n';
import { FEEDBACK_COPY_BY_LOCALE } from './feedbackCopy';
import { FeedbackPopover, type FeedbackSubmissionPayload } from './FeedbackPopover';

vi.mock('./AccountSettings', () => ({
  useAccountSummary: () => ({ account: null, error: false, refresh: async () => null }),
}));

let host: HTMLDivElement | null = null;
let root: Root | null = null;

function mount(node: React.ReactElement, locale: 'zh-CN' | 'en' = 'zh-CN') {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => {
    root!.render(<I18nProvider initialLocale={locale}>{node}</I18nProvider>);
  });
}

afterEach(() => {
  if (root) {
    act(() => {
      root!.unmount();
    });
    root = null;
  }
  host?.remove();
  host = null;
});

describe('FeedbackPopover modal', () => {
  it('opens centered modal in zh-CN with domestic channels, validates, submits, and resets', async () => {
    const submitted: FeedbackSubmissionPayload[] = [];
    const onSubmit = vi.fn(async (payload: FeedbackSubmissionPayload) => {
      submitted.push(payload);
    });

    mount(<FeedbackPopover onSubmitFeedback={onSubmit} />, 'zh-CN');

    const trigger = document.querySelector<HTMLButtonElement>('.motion-feedback-trigger');
    expect(trigger).not.toBeNull();
    expect(trigger?.getAttribute('aria-label')).toBe('反馈与建议');

    act(() => {
      trigger!.click();
    });

    const dialog = document.querySelector<HTMLElement>('[role="dialog"][aria-modal="true"]');
    expect(dialog).not.toBeNull();

    const textarea = dialog!.querySelector<HTMLTextAreaElement>('textarea');
    const submitBtn = dialog!.querySelector<HTMLButtonElement>('button[type="submit"]');
    expect(textarea).not.toBeNull();
    expect(submitBtn?.disabled).toBe(true);

    const chips = Array.from(dialog!.querySelectorAll<HTMLButtonElement>('button[aria-pressed]'));
    expect(chips.some(btn => btn.textContent === '公众号')).toBe(true);
    const otherChip = chips.find(btn => btn.textContent === '其他');
    expect(otherChip).not.toBeUndefined();
    act(() => {
      otherChip!.click();
    });

    const nativeTextareaSetter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
    const nativeInputSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    act(() => {
      nativeTextareaSetter.call(textarea!, '希望支持快速反馈');
      textarea!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const inputs = Array.from(dialog!.querySelectorAll<HTMLInputElement>('input[type="text"]'));
    expect(inputs.length).toBe(2);
    act(() => {
      nativeInputSetter.call(inputs[0], '公众号推荐');
      inputs[0].dispatchEvent(new Event('input', { bubbles: true }));
      nativeInputSetter.call(inputs[1], 'wx_creator_01');
      inputs[1].dispatchEvent(new Event('input', { bubbles: true }));
    });

    expect(submitBtn!.disabled).toBe(false);

    await act(async () => {
      submitBtn!.click();
    });

    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(submitted[0]).toMatchObject({
      message: '希望支持快速反馈',
      source: 'other',
      sourceDetail: '公众号推荐',
      contact: 'wx_creator_01',
      user: { isGuest: true, email: null, name: null, plan: null },
      context: { locale: 'zh-CN', regionProfile: 'cn' },
    });

    expect(dialog!.textContent).toContain('收到啦！');

    const doneBtn = Array.from(dialog!.querySelectorAll<HTMLButtonElement>('button')).find(
      btn => btn.textContent === '好的',
    );
    act(() => {
      doneBtn!.click();
    });
    expect(document.querySelector('[role="dialog"]')).toBeNull();

    act(() => {
      trigger!.click();
    });
    expect(document.querySelector<HTMLTextAreaElement>('[role="dialog"] textarea')?.value).toBe('');
  });

  it('shows overseas acquisition channels and global regionProfile for non-zh locales', async () => {
    const submitted: FeedbackSubmissionPayload[] = [];
    const onSubmit = vi.fn(async (payload: FeedbackSubmissionPayload) => {
      submitted.push(payload);
    });

    mount(<FeedbackPopover onSubmitFeedback={onSubmit} />, 'en');

    act(() => {
      document.querySelector<HTMLButtonElement>('.motion-feedback-trigger')!.click();
    });

    const dialog = document.querySelector<HTMLElement>('[role="dialog"][aria-modal="true"]')!;
    const chips = Array.from(dialog.querySelectorAll<HTMLButtonElement>('button[aria-pressed]'));
    const aiChip = chips.find(btn => btn.textContent === 'Google / AI');
    expect(chips.some(btn => btn.textContent === 'X / Twitter')).toBe(true);
    expect(chips.some(btn => btn.textContent === 'TikTok')).toBe(true);
    expect(aiChip).not.toBeUndefined();

    const textarea = dialog.querySelector<HTMLTextAreaElement>('textarea')!;
    const nativeTextareaSetter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
    act(() => {
      aiChip!.click();
      nativeTextareaSetter.call(textarea, 'Smooth workflow');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });

    await act(async () => {
      dialog.querySelector<HTMLButtonElement>('button[type="submit"]')!.click();
    });

    expect(submitted[0]).toMatchObject({
      message: 'Smooth workflow',
      source: 'ai_assistant',
      context: { locale: 'en', regionProfile: 'global' },
    });
    expect(dialog.textContent).toContain('Got it, thank you!');
  });

  it('attaches signed-in account metadata when submitted by a logged-in user', async () => {
    const submitted: FeedbackSubmissionPayload[] = [];
    const signedInAccount: AccountSummary = {
      state: 'signed-in',
      user: { name: 'Creator A', email: 'creator@example.com' },
      plan: 'plus',
      consoleUrl: 'https://open-design.ai',
    };

    mount(
      <FeedbackPopover
        account={signedInAccount}
        onSubmitFeedback={payload => {
          submitted.push(payload);
        }}
      />,
      'zh-CN',
    );

    act(() => {
      document.querySelector<HTMLButtonElement>('.motion-feedback-trigger')!.click();
    });
    const dialog = document.querySelector<HTMLElement>('[role="dialog"][aria-modal="true"]')!;
    const textarea = dialog.querySelector<HTMLTextAreaElement>('textarea')!;
    const nativeTextareaSetter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
    act(() => {
      nativeTextareaSetter.call(textarea, '已登录用户反馈');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      dialog.querySelector<HTMLButtonElement>('button[type="submit"]')!.click();
    });

    expect(submitted[0].user).toEqual({
      isGuest: false,
      email: 'creator@example.com',
      name: 'Creator A',
      plan: 'plus',
    });
  });

  it('provides localized copy and compact pill labels for all 11 supported locales', () => {
    for (const { locale } of languages) {
      const copy = FEEDBACK_COPY_BY_LOCALE[locale];
      expect(copy).toBeDefined();
      expect(copy.pillLabel.length).toBeGreaterThan(0);
      expect(copy.pillLabel.length).toBeLessThanOrEqual(10);
      expect(copy.title.length).toBeGreaterThan(0);
      expect(copy.sources.length).toBeGreaterThanOrEqual(8);
    }
  });
});
