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

describe('FeedbackPopover', () => {
  it('opens the form, validates required message, submits payload, and resets after closing', async () => {
    const submitted: FeedbackSubmissionPayload[] = [];
    const onSubmit = vi.fn(async (payload: FeedbackSubmissionPayload) => {
      submitted.push(payload);
    });

    mount(<FeedbackPopover onSubmitFeedback={onSubmit} />);

    const trigger = document.querySelector<HTMLButtonElement>('.motion-feedback-trigger');
    expect(trigger).not.toBeNull();
    expect(trigger?.getAttribute('aria-label')).toBe('问题反馈');

    act(() => {
      trigger!.click();
    });

    const textarea = document.querySelector<HTMLTextAreaElement>('textarea');
    const submitBtn = document.querySelector<HTMLButtonElement>('button[type="submit"]');
    expect(textarea).not.toBeNull();
    expect(submitBtn?.disabled).toBe(true);

    // Selecting "其他" reveals the custom source input
    const otherChip = Array.from(document.querySelectorAll<HTMLButtonElement>('button[aria-pressed]')).find(
      btn => btn.textContent === '其他',
    );
    expect(otherChip).not.toBeUndefined();
    act(() => {
      otherChip!.click();
    });
    expect(otherChip!.getAttribute('aria-pressed')).toBe('true');

    // Fill message, other source detail, and contact
    const nativeTextareaSetter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
    const nativeInputSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    act(() => {
      nativeTextareaSetter.call(textarea!, '生成预览有点慢');
      textarea!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const inputs = Array.from(document.querySelectorAll<HTMLInputElement>('input[type="text"]'));
    expect(inputs.length).toBe(2);
    act(() => {
      nativeInputSetter.call(inputs[0], '朋友社群');
      inputs[0].dispatchEvent(new Event('input', { bubbles: true }));
      nativeInputSetter.call(inputs[1], 'user@example.com');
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
      sourceDetail: '朋友社群',
      contact: 'user@example.com',
      context: { locale: 'zh-CN' },
    });

    // Submitted state is shown
    expect(document.body.textContent).toContain('收到啦，感谢你的反馈！');

    // Clicking "完成" closes and resets form for next open
    const doneBtn = Array.from(document.querySelectorAll<HTMLButtonElement>('button')).find(
      btn => btn.textContent === '完成',
    );
    expect(doneBtn).not.toBeUndefined();
    act(() => {
      doneBtn!.click();
    });
    act(() => {
      trigger!.click();
    });
    const reopenedTextarea = document.querySelector<HTMLTextAreaElement>('textarea');
    expect(reopenedTextarea?.value).toBe('');
  });
});
