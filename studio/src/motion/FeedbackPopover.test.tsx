// @vitest-environment jsdom
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { I18nProvider } from '../i18n/I18n';
import { FeedbackPopover, type FeedbackSubmissionPayload } from './FeedbackPopover';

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
    expect(trigger?.getAttribute('aria-label')).toBe('问题反馈');

    act(() => {
      trigger!.click();
    });

    const dialog = document.querySelector<HTMLElement>('[role="dialog"][aria-modal="true"]');
    expect(dialog).not.toBeNull();

    const textarea = dialog!.querySelector<HTMLTextAreaElement>('textarea');
    const submitBtn = dialog!.querySelector<HTMLButtonElement>('button[type="submit"]');
    expect(textarea).not.toBeNull();
    expect(submitBtn?.disabled).toBe(true);

    // Verify domestic channel chip ("公众号 / 微信") and "其他" custom input
    const chips = Array.from(dialog!.querySelectorAll<HTMLButtonElement>('button[aria-pressed]'));
    expect(chips.some(btn => btn.textContent === '公众号 / 微信')).toBe(true);
    const otherChip = chips.find(btn => btn.textContent === '其他');
    expect(otherChip).not.toBeUndefined();
    act(() => {
      otherChip!.click();
    });
    expect(otherChip!.getAttribute('aria-pressed')).toBe('true');

    const nativeTextareaSetter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
    const nativeInputSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    act(() => {
      nativeTextareaSetter.call(textarea!, '生成预览有点慢');
      textarea!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const inputs = Array.from(dialog!.querySelectorAll<HTMLInputElement>('input[type="text"]'));
    expect(inputs.length).toBe(2);
    act(() => {
      nativeInputSetter.call(inputs[0], '布鲁斯 AI 公众号');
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
      message: '生成预览有点慢',
      source: 'other',
      sourceDetail: '布鲁斯 AI 公众号',
      contact: 'wx_creator_01',
      context: { locale: 'zh-CN', regionProfile: 'cn' },
    });

    expect(dialog!.textContent).toContain('收到啦，感谢你的反馈！');

    const doneBtn = Array.from(dialog!.querySelectorAll<HTMLButtonElement>('button')).find(
      btn => btn.textContent === '完成',
    );
    act(() => {
      doneBtn!.click();
    });
    expect(document.querySelector('[role="dialog"]')).toBeNull();

    // Reopening resets form state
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
    const aiChip = chips.find(btn => btn.textContent === 'ChatGPT / AI');
    expect(chips.some(btn => btn.textContent === 'GitHub')).toBe(true);
    expect(aiChip).not.toBeUndefined();

    const textarea = dialog.querySelector<HTMLTextAreaElement>('textarea')!;
    const nativeTextareaSetter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
    act(() => {
      aiChip!.click();
      nativeTextareaSetter.call(textarea, 'Love the game export flow');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });

    await act(async () => {
      dialog.querySelector<HTMLButtonElement>('button[type="submit"]')!.click();
    });

    expect(submitted[0]).toMatchObject({
      message: 'Love the game export flow',
      source: 'ai_assistant',
      context: { locale: 'en', regionProfile: 'global' },
    });
    expect(dialog.textContent).toContain('Thanks for your feedback!');
  });
});
