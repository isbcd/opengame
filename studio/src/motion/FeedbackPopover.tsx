import { useId, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { IconButton } from 'open-design-ui/icon-button';
import { Popover } from '../components/ui/Popover';
import { RemixIcon } from '../icons/RemixIcons';
import { useI18n } from '../i18n/I18n';
import styles from './FeedbackPopover.module.css';

const MAX_MESSAGE_LENGTH = 1000;

export type FeedbackSourceId =
  | 'xiaohongshu'
  | 'x'
  | 'youtube'
  | 'bilibili'
  | 'friend'
  | 'search'
  | 'other';

export interface FeedbackSubmissionPayload {
  message: string;
  source: FeedbackSourceId | null;
  sourceDetail: string | null;
  contact: string | null;
  context: {
    url: string;
    locale: string;
    submittedAt: string;
  };
}

interface FeedbackCopy {
  triggerLabel: string;
  title: string;
  subtitle: string;
  closeLabel: string;
  messageLabel: string;
  messagePlaceholder: string;
  sourceLabel: string;
  optionalTag: string;
  otherPlaceholder: string;
  contactLabel: string;
  contactPlaceholder: string;
  contextHint: string;
  submitLabel: string;
  submittingLabel: string;
  errorFallback: string;
  successTitle: string;
  successBody: string;
  anotherLabel: string;
  doneLabel: string;
  sources: ReadonlyArray<{ id: FeedbackSourceId; label: string }>;
}

const ZH_COPY: FeedbackCopy = {
  triggerLabel: '问题反馈',
  title: '问题与建议反馈',
  subtitle: '告诉我们你遇到的卡点或想法，我们会尽快跟进',
  closeLabel: '关闭反馈表单',
  messageLabel: '遇到的问题或反馈',
  messagePlaceholder: '遇到卡顿、报错，或有想要的功能？直接告诉我们…',
  sourceLabel: '从哪儿知道我们的？',
  optionalTag: '选填',
  otherPlaceholder: '方便补充一下具体渠道吗？',
  contactLabel: '联系方式',
  contactPlaceholder: '邮箱 / 微信 / Discord（方便我们回访）',
  contextHint: '提交时自动附带当前页面信息以便排查',
  submitLabel: '提交反馈',
  submittingLabel: '提交中…',
  errorFallback: '提交失败，请稍后重试',
  successTitle: '收到啦，感谢你的反馈！',
  successBody: '你的反馈已记录，我们会尽快查看并持续优化体验。',
  anotherLabel: '再写一条',
  doneLabel: '完成',
  sources: [
    { id: 'xiaohongshu', label: '小红书' },
    { id: 'x', label: 'X / Twitter' },
    { id: 'youtube', label: 'YouTube' },
    { id: 'bilibili', label: 'B站' },
    { id: 'friend', label: '朋友推荐' },
    { id: 'search', label: '搜索引擎' },
    { id: 'other', label: '其他' },
  ],
};

const EN_COPY: FeedbackCopy = {
  triggerLabel: 'Send feedback',
  title: 'Share feedback',
  subtitle: 'Tell us what went wrong or what you want next',
  closeLabel: 'Close feedback form',
  messageLabel: 'Issue or feedback',
  messagePlaceholder: 'Hit a bug, slow step, or have an idea? Tell us here…',
  sourceLabel: 'How did you hear about us?',
  optionalTag: 'Optional',
  otherPlaceholder: 'Where did you find us?',
  contactLabel: 'Contact',
  contactPlaceholder: 'Email / Discord (so we can follow up)',
  contextHint: 'Current page info is attached automatically',
  submitLabel: 'Submit',
  submittingLabel: 'Sending…',
  errorFallback: 'Could not submit feedback. Please try again.',
  successTitle: 'Thanks for your feedback!',
  successBody: 'We received your note and will review it soon.',
  anotherLabel: 'Send another',
  doneLabel: 'Done',
  sources: [
    { id: 'x', label: 'X / Twitter' },
    { id: 'youtube', label: 'YouTube' },
    { id: 'friend', label: 'Friend' },
    { id: 'search', label: 'Search' },
    { id: 'xiaohongshu', label: 'Xiaohongshu' },
    { id: 'other', label: 'Other' },
  ],
};

export interface FeedbackPopoverProps {
  /** Optional custom submit handler (defaults to local demo submit until backend endpoint is wired). */
  onSubmitFeedback?: (payload: FeedbackSubmissionPayload) => Promise<void> | void;
  /** Optional initial contact (e.g. signed-in account email). */
  defaultContact?: string;
}

export function FeedbackPopover({
  onSubmitFeedback,
  defaultContact = '',
}: FeedbackPopoverProps = {}) {
  const { locale } = useI18n();
  const copy = locale === 'zh-CN' ? ZH_COPY : EN_COPY;

  const [open, setOpen] = useState(false);
  const [view, setView] = useState<'form' | 'submitted'>('form');
  const [message, setMessage] = useState('');
  const [source, setSource] = useState<FeedbackSourceId | null>(null);
  const [sourceOther, setSourceOther] = useState('');
  const [contact, setContact] = useState(defaultContact);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const messageId = useId();
  const contactId = useId();

  const trimmedMessage = message.trim();
  const canSubmit = trimmedMessage.length > 0 && !submitting;

  const resetForm = () => {
    setView('form');
    setMessage('');
    setSource(null);
    setSourceOther('');
    setContact(defaultContact);
    setError(null);
    setSubmitting(false);
  };

  const handleOpenChange = (nextOpen: boolean) => {
    setOpen(nextOpen);
    if (!nextOpen && view === 'submitted') {
      resetForm();
    }
  };

  const submit = async () => {
    if (!canSubmit) return;
    setSubmitting(true);
    setError(null);
    const payload: FeedbackSubmissionPayload = {
      message: trimmedMessage,
      source,
      sourceDetail: source === 'other' && sourceOther.trim() ? sourceOther.trim() : null,
      contact: contact.trim() || null,
      context: {
        url: typeof window !== 'undefined' ? window.location.href : '',
        locale,
        submittedAt: new Date().toISOString(),
      },
    };
    try {
      if (onSubmitFeedback) {
        await onSubmitFeedback(payload);
      } else {
        // TODO(OPEND-6923): wire backend feedback endpoint / Feishu webhook.
        await new Promise(resolve => window.setTimeout(resolve, 220));
        console.info('[FeedbackPopover demo submit]', payload);
      }
      setView('submitted');
    } catch {
      setError(copy.errorFallback);
    } finally {
      setSubmitting(false);
    }
  };

  const handleFormSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void submit();
  };

  const handleTextareaKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter' && canSubmit) {
      event.preventDefault();
      void submit();
    }
  };

  return (
    <Popover
      open={open}
      onOpenChange={handleOpenChange}
      side="bottom"
      align="end"
      sideOffset={8}
      tooltip={copy.triggerLabel}
      aria-label={copy.title}
      initialFocus={textareaRef}
      className={styles.popover}
      trigger={
        <IconButton
          variant="ghost"
          type="button"
          className={`motion-icon-button motion-feedback-trigger ${styles.trigger}`}
          aria-label={copy.triggerLabel}
          icon={<RemixIcon name="chat-1-line" size={16} />}
        />
      }
    >
      {view === 'form' ? (
        <>
          <div className={styles.header}>
            <div className={styles.titleGroup}>
              <h2 className={styles.title}>{copy.title}</h2>
              <p className={styles.subtitle}>{copy.subtitle}</p>
            </div>
            <button
              type="button"
              className={styles.closeBtn}
              aria-label={copy.closeLabel}
              onClick={() => handleOpenChange(false)}
            >
              <RemixIcon name="close-line" size={16} />
            </button>
          </div>

          <form className={styles.form} onSubmit={handleFormSubmit} noValidate>
            <div className={styles.field}>
              <div className={styles.labelRow}>
                <label className={styles.label} htmlFor={messageId}>
                  {copy.messageLabel}
                  <span className={styles.required} aria-hidden="true">*</span>
                </label>
                {message.length > 0 && (
                  <span className={styles.counter}>
                    {message.length}/{MAX_MESSAGE_LENGTH}
                  </span>
                )}
              </div>
              <textarea
                ref={textareaRef}
                id={messageId}
                className={styles.textarea}
                value={message}
                maxLength={MAX_MESSAGE_LENGTH}
                required
                placeholder={copy.messagePlaceholder}
                onChange={event => {
                  setMessage(event.target.value);
                  if (error) setError(null);
                }}
                onKeyDown={handleTextareaKeyDown}
              />
            </div>

            <div className={styles.field}>
              <div className={styles.labelRow}>
                <span className={styles.label}>{copy.sourceLabel}</span>
                <span className={styles.optional}>{copy.optionalTag}</span>
              </div>
              <div className={styles.chips} role="group" aria-label={copy.sourceLabel}>
                {copy.sources.map(option => {
                  const selected = source === option.id;
                  return (
                    <button
                      key={option.id}
                      type="button"
                      className={styles.chip}
                      aria-pressed={selected}
                      onClick={() => setSource(selected ? null : option.id)}
                    >
                      {option.label}
                    </button>
                  );
                })}
              </div>
              {source === 'other' && (
                <input
                  type="text"
                  className={`${styles.input} ${styles.otherInput}`}
                  value={sourceOther}
                  maxLength={120}
                  placeholder={copy.otherPlaceholder}
                  onChange={event => setSourceOther(event.target.value)}
                />
              )}
            </div>

            <div className={styles.field}>
              <div className={styles.labelRow}>
                <label className={styles.label} htmlFor={contactId}>
                  {copy.contactLabel}
                </label>
                <span className={styles.optional}>{copy.optionalTag}</span>
              </div>
              <input
                id={contactId}
                type="text"
                className={styles.input}
                value={contact}
                maxLength={120}
                placeholder={copy.contactPlaceholder}
                onChange={event => setContact(event.target.value)}
              />
            </div>

            {error && (
              <p className={styles.error} role="alert">
                {error}
              </p>
            )}

            <div className={styles.footer}>
              <p className={styles.hint}>{copy.contextHint}</p>
              <button
                type="submit"
                className={styles.submitBtn}
                disabled={!canSubmit}
              >
                {submitting ? copy.submittingLabel : copy.submitLabel}
              </button>
            </div>
          </form>
        </>
      ) : (
        <div className={styles.successBody} role="status" aria-live="polite">
          <div className={styles.successIcon} aria-hidden="true">
            <RemixIcon name="checkbox-circle-fill" size={24} />
          </div>
          <h2 className={styles.successTitle}>{copy.successTitle}</h2>
          <p className={styles.successText}>{copy.successBody}</p>
          <div className={styles.successActions}>
            <button
              type="button"
              className={styles.secondaryBtn}
              onClick={resetForm}
            >
              {copy.anotherLabel}
            </button>
            <button
              type="button"
              className={styles.submitBtn}
              onClick={() => handleOpenChange(false)}
            >
              {copy.doneLabel}
            </button>
          </div>
        </div>
      )}
    </Popover>
  );
}
