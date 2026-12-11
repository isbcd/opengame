import { useEffect, useId, useRef, useState, type FormEvent, type KeyboardEvent, type MouseEvent } from 'react';
import { createPortal } from 'react-dom';
import { Button } from 'open-design-ui/button';
import { IconButton } from 'open-design-ui/icon-button';
import { Tooltip } from '../components/ui/Tooltip';
import { useDialogBehavior } from '../components/ui/useDialogBehavior';
import { RemixIcon } from '../icons/RemixIcons';
import { useI18n } from '../i18n/I18n';
import styles from './FeedbackPopover.module.css';

const MAX_MESSAGE_LENGTH = 1000;

export type FeedbackSourceId =
  | 'x'
  | 'wechat_article'
  | 'xiaohongshu'
  | 'bilibili'
  | 'douyin'
  | 'youtube'
  | 'tiktok'
  | 'instagram'
  | 'github'
  | 'ai_assistant'
  | 'search'
  | 'friend'
  | 'other';

export interface FeedbackSubmissionPayload {
  message: string;
  source: FeedbackSourceId | null;
  sourceDetail: string | null;
  contact: string | null;
  context: {
    url: string;
    locale: string;
    regionProfile: 'cn' | 'global';
    submittedAt: string;
  };
}

interface FeedbackCopy {
  triggerLabel: string;
  pillLabel: string;
  title: string;
  closeLabel: string;
  messageLabel: string;
  messagePlaceholder: string;
  sourceLabel: string;
  optionalTag: string;
  otherPlaceholder: string;
  contactLabel: string;
  contactPlaceholder: string;
  cancelLabel: string;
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
  triggerLabel: '反馈与建议',
  pillLabel: '反馈',
  title: '反馈与建议',
  closeLabel: '关闭',
  messageLabel: '想和我们说点什么？',
  messagePlaceholder: '遇到什么问题，或者有好点子？都可以直接写下来…',
  sourceLabel: '你是从哪儿发现我们的？',
  optionalTag: '选填',
  otherPlaceholder: '方便告诉我们具体是哪儿吗？',
  contactLabel: '怎么联系到你',
  contactPlaceholder: '微信或邮箱，方便我们回复你',
  cancelLabel: '取消',
  submitLabel: '发送反馈',
  submittingLabel: '发送中…',
  errorFallback: '发送失败了，请稍后再试一次',
  successTitle: '收到啦！',
  successBody: '谢谢你的分享，我们会认真看每一条反馈。',
  anotherLabel: '再说一条',
  doneLabel: '好的',
  sources: [
    { id: 'x', label: 'X / Twitter' },
    { id: 'wechat_article', label: '公众号' },
    { id: 'xiaohongshu', label: '小红书' },
    { id: 'bilibili', label: 'B站' },
    { id: 'douyin', label: '抖音' },
    { id: 'youtube', label: 'YouTube' },
    { id: 'github', label: 'GitHub' },
    { id: 'friend', label: '朋友推荐' },
    { id: 'other', label: '其他' },
  ],
};

const EN_COPY: FeedbackCopy = {
  triggerLabel: 'Share feedback',
  pillLabel: 'Feedback',
  title: 'Share feedback',
  closeLabel: 'Close',
  messageLabel: "What's on your mind?",
  messagePlaceholder: 'Run into a snag or have an idea? Tell us anything…',
  sourceLabel: 'How did you find us?',
  optionalTag: 'Optional',
  otherPlaceholder: 'Where did you hear about us?',
  contactLabel: 'How can we reach you?',
  contactPlaceholder: 'Email or Discord so we can reply',
  cancelLabel: 'Cancel',
  submitLabel: 'Send feedback',
  submittingLabel: 'Sending…',
  errorFallback: "Couldn't send right now. Please try again.",
  successTitle: 'Got it, thank you!',
  successBody: 'We read every note and appreciate you taking the time.',
  anotherLabel: 'Send another',
  doneLabel: 'Done',
  sources: [
    { id: 'x', label: 'X / Twitter' },
    { id: 'youtube', label: 'YouTube' },
    { id: 'tiktok', label: 'TikTok' },
    { id: 'instagram', label: 'Instagram' },
    { id: 'github', label: 'GitHub' },
    { id: 'ai_assistant', label: 'Google / AI' },
    { id: 'friend', label: 'Friend' },
    { id: 'other', label: 'Other' },
  ],
};

export interface FeedbackPopoverProps {
  /** Optional custom submit handler (defaults to local demo submit until backend endpoint is wired). */
  onSubmitFeedback?: (payload: FeedbackSubmissionPayload) => Promise<void> | void;
  /** Optional initial contact (e.g. signed-in account email). */
  defaultContact?: string;
  /** Tooltip placement for top-bar vs. bottom-docked triggers. */
  tooltipSide?: 'top' | 'bottom';
  /** Visual density: labeled pill for top bars, compact icon for tight sidebars. */
  triggerVariant?: 'pill' | 'icon';
}

export function FeedbackPopover({
  onSubmitFeedback,
  defaultContact = '',
  tooltipSide = 'bottom',
  triggerVariant = 'pill',
}: FeedbackPopoverProps = {}) {
  const { locale } = useI18n();
  const isZh = locale === 'zh-CN';
  const copy = isZh ? ZH_COPY : EN_COPY;

  const [open, setOpen] = useState(false);
  const [view, setView] = useState<'form' | 'submitted'>('form');
  const [message, setMessage] = useState('');
  const [source, setSource] = useState<FeedbackSourceId | null>(null);
  const [sourceOther, setSourceOther] = useState('');
  const [contact, setContact] = useState(defaultContact);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const dialogRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const titleId = useId();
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

  const closeDialog = () => {
    setOpen(false);
    if (view === 'submitted') {
      resetForm();
    }
  };

  useDialogBehavior({
    open,
    onClose: closeDialog,
    containerRef: dialogRef,
  });

  useEffect(() => {
    if (!open || view !== 'form') return;
    const frame = window.requestAnimationFrame(() => {
      textareaRef.current?.focus();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [open, view]);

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
        regionProfile: isZh ? 'cn' : 'global',
        submittedAt: new Date().toISOString(),
      },
    };
    try {
      if (onSubmitFeedback) {
        await onSubmitFeedback(payload);
      } else {
        // TODO(OPEND-6923): wire backend feedback endpoint / Feishu webhook.
        await new Promise(resolve => window.setTimeout(resolve, 220));
        console.info('[FeedbackModal demo submit]', payload);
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

  const handleBackdropMouseDown = (event: MouseEvent<HTMLDivElement>) => {
    if (event.target === event.currentTarget) {
      closeDialog();
    }
  };

  const modal = open ? (
    <div
      className={styles.backdrop}
      data-motion-ui=""
      data-motion-studio=""
      onMouseDown={handleBackdropMouseDown}
    >
      <div
        ref={dialogRef}
        className={styles.dialog}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
      >
        {view === 'form' ? (
          <>
            <div className={styles.header}>
              <h2 id={titleId} className={styles.title}>{copy.title}</h2>
              <IconButton
                variant="ghost"
                type="button"
                className="motion-icon-button"
                aria-label={copy.closeLabel}
                onClick={closeDialog}
                icon={<RemixIcon name="close-line" size={16} />}
              />
            </div>

            <form className={styles.form} id={`${titleId}-form`} onSubmit={handleFormSubmit} noValidate>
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
                      <Button
                        key={option.id}
                        variant="plain"
                        type="button"
                        className={styles.chip}
                        aria-pressed={selected}
                        onClick={() => setSource(selected ? null : option.id)}
                      >
                        {option.label}
                      </Button>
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
            </form>

            <div className={styles.footer}>
              <Button variant="ghost" type="button" className={styles.cancelBtn} onClick={closeDialog}>
                {copy.cancelLabel}
              </Button>
              <Button
                variant="plain"
                type="submit"
                form={`${titleId}-form`}
                className={styles.primaryBtn}
                disabled={!canSubmit}
              >
                {submitting ? copy.submittingLabel : copy.submitLabel}
              </Button>
            </div>
          </>
        ) : (
          <div className={styles.successBody} role="status" aria-live="polite">
            <div className={styles.successIcon} aria-hidden="true">
              <RemixIcon name="checkbox-circle-fill" size={24} />
            </div>
            <h2 id={titleId} className={styles.successTitle}>{copy.successTitle}</h2>
            <p className={styles.successText}>{copy.successBody}</p>
            <div className={styles.successActions}>
              <Button variant="ghost" type="button" className={styles.cancelBtn} onClick={resetForm}>
                {copy.anotherLabel}
              </Button>
              <Button variant="plain" type="button" className={styles.primaryBtn} onClick={closeDialog}>
                {copy.doneLabel}
              </Button>
            </div>
          </div>
        )}
      </div>
    </div>
  ) : null;

  return (
    <>
      <Tooltip label={copy.triggerLabel} side={tooltipSide}>
        {triggerVariant === 'pill' ? (
          <Button
            variant="plain"
            type="button"
            className={`motion-feedback-trigger ${styles.pillTrigger}`}
            aria-label={copy.triggerLabel}
            aria-haspopup="dialog"
            aria-expanded={open}
            onClick={() => setOpen(true)}
          >
            <RemixIcon name="chat-1-line" size={14} />
            <span>{copy.pillLabel}</span>
          </Button>
        ) : (
          <IconButton
            variant="ghost"
            type="button"
            className={`motion-icon-button motion-feedback-trigger ${styles.trigger}`}
            aria-label={copy.triggerLabel}
            aria-haspopup="dialog"
            aria-expanded={open}
            onClick={() => setOpen(true)}
            icon={<RemixIcon name="chat-1-line" size={16} />}
          />
        )}
      </Tooltip>
      {modal && typeof document !== 'undefined' ? createPortal(modal, document.body) : null}
    </>
  );
}
