import { useEffect, useId, useRef, useState, type FormEvent, type KeyboardEvent, type MouseEvent } from 'react';
import { createPortal } from 'react-dom';
import { IconButton } from 'open-design-ui/icon-button';
import { Tooltip } from '../components/ui/Tooltip';
import { useDialogBehavior } from '../components/ui/useDialogBehavior';
import { RemixIcon } from '../icons/RemixIcons';
import { useI18n } from '../i18n/I18n';
import styles from './FeedbackPopover.module.css';

const MAX_MESSAGE_LENGTH = 1000;

export type FeedbackSourceId =
  | 'wechat_article'
  | 'github'
  | 'xiaohongshu'
  | 'bilibili'
  | 'x'
  | 'youtube'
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

/**
 * Domestic (zh-CN) copy aligned with verified user acquisition channels:
 * WeChat tech articles, GitHub open-source, Xiaohongshu, Bilibili, X, AI tools, referrals.
 */
const ZH_COPY: FeedbackCopy = {
  triggerLabel: '问题反馈',
  title: '问题与建议反馈',
  subtitle: '无论遇到卡顿报错，还是有想要的功能或模板，直接告诉我们',
  closeLabel: '关闭反馈弹窗',
  messageLabel: '遇到的问题或想法',
  messagePlaceholder: '比如：生成太慢、某个功能报错、想做某类游戏/视频模板…',
  sourceLabel: '你是从哪儿发现我们的？',
  optionalTag: '选填',
  otherPlaceholder: '方便补充一下具体渠道或推荐人吗？',
  contactLabel: '联系方式',
  contactPlaceholder: '微信号 / 邮箱（方便我们回访并同步进展）',
  contextHint: '自动附带当前页面信息以便排查',
  cancelLabel: '取消',
  submitLabel: '提交反馈',
  submittingLabel: '提交中…',
  errorFallback: '提交失败，请稍后重试（你的内容已保留）',
  successTitle: '收到啦，感谢你的反馈！',
  successBody: '你的声音已同步给产品与研发团队，我们会尽快查看并持续优化。',
  anotherLabel: '再写一条',
  doneLabel: '完成',
  sources: [
    { id: 'wechat_article', label: '公众号 / 微信' },
    { id: 'github', label: 'GitHub' },
    { id: 'xiaohongshu', label: '小红书' },
    { id: 'bilibili', label: 'B站' },
    { id: 'x', label: 'X / Twitter' },
    { id: 'ai_assistant', label: 'AI 推荐' },
    { id: 'friend', label: '朋友推荐' },
    { id: 'other', label: '其他' },
  ],
};

/**
 * Global copy aligned with verified overseas user acquisition channels:
 * GitHub open-source, X (Twitter), ChatGPT / AI tools, Google search, YouTube, referrals.
 */
const EN_COPY: FeedbackCopy = {
  triggerLabel: 'Send feedback',
  title: 'Share your feedback',
  subtitle: 'Hit a snag, or have a workflow or template in mind? Tell us directly.',
  closeLabel: 'Close feedback dialog',
  messageLabel: 'Issue or suggestion',
  messagePlaceholder: 'e.g. a bug you ran into, slow generation, or a game/video workflow you want…',
  sourceLabel: 'How did you find OpenDesign?',
  optionalTag: 'Optional',
  otherPlaceholder: 'Where did you hear about us?',
  contactLabel: 'Contact',
  contactPlaceholder: 'Email / Discord / X (so we can follow up)',
  contextHint: 'Current page context is attached automatically',
  cancelLabel: 'Cancel',
  submitLabel: 'Send feedback',
  submittingLabel: 'Sending…',
  errorFallback: 'Could not submit right now. Please try again (your text is safe).',
  successTitle: 'Thanks for your feedback!',
  successBody: 'Your note is with our product & engineering team. We read every submission.',
  anotherLabel: 'Send another',
  doneLabel: 'Done',
  sources: [
    { id: 'github', label: 'GitHub' },
    { id: 'x', label: 'X / Twitter' },
    { id: 'ai_assistant', label: 'ChatGPT / AI' },
    { id: 'search', label: 'Google / Search' },
    { id: 'youtube', label: 'YouTube' },
    { id: 'friend', label: 'Friend / Team' },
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
        await new Promise(resolve => window.setTimeout(resolve, 240));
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
              <div className={styles.headerLead}>
                <span className={styles.badgeIcon} aria-hidden="true">
                  <RemixIcon name="chat-1-line" size={18} />
                </span>
                <div className={styles.titleGroup}>
                  <h2 id={titleId} className={styles.title}>{copy.title}</h2>
                  <p className={styles.subtitle}>{copy.subtitle}</p>
                </div>
              </div>
              <div className={styles.headerControls}>
                <span className={styles.escBadge} aria-hidden="true">ESC</span>
                <button
                  type="button"
                  className={styles.closeBtn}
                  aria-label={copy.closeLabel}
                  onClick={closeDialog}
                >
                  <RemixIcon name="close-line" size={17} />
                </button>
              </div>
            </div>

            <form className={styles.form} id={`${titleId}-form`} onSubmit={handleFormSubmit} noValidate>
              <div className={styles.field}>
                <div className={styles.labelRow}>
                  <label className={styles.label} htmlFor={messageId}>
                    {copy.messageLabel}
                    <span className={styles.requiredDot} aria-hidden="true" />
                  </label>
                  {message.length > 0 && (
                    <span className={styles.counter}>
                      {message.length}/{MAX_MESSAGE_LENGTH}
                    </span>
                  )}
                </div>
                <div className={styles.textareaWrap}>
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
                  <div className={styles.textareaMeta} aria-hidden="true">
                    <span className={styles.shortcutHint}>⌘ ↵</span>
                  </div>
                </div>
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
            </form>

            <div className={styles.footer}>
              <p className={styles.hint}>
                <RemixIcon name="shield-check-line" size={14} />
                <span>{copy.contextHint}</span>
              </p>
              <div className={styles.footerActions}>
                <button
                  type="button"
                  className={styles.secondaryBtn}
                  onClick={closeDialog}
                >
                  {copy.cancelLabel}
                </button>
                <button
                  type="submit"
                  form={`${titleId}-form`}
                  className={styles.submitBtn}
                  disabled={!canSubmit}
                >
                  <span>{submitting ? copy.submittingLabel : copy.submitLabel}</span>
                  {!submitting && <span className={styles.submitKey} aria-hidden="true">↵</span>}
                </button>
              </div>
            </div>
          </>
        ) : (
          <div className={styles.successBody} role="status" aria-live="polite">
            <div className={styles.successIcon} aria-hidden="true">
              <RemixIcon name="checkbox-circle-fill" size={28} />
            </div>
            <h2 id={titleId} className={styles.successTitle}>{copy.successTitle}</h2>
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
                onClick={closeDialog}
              >
                {copy.doneLabel}
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  ) : null;

  return (
    <>
      <Tooltip label={copy.triggerLabel} side="bottom">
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
      </Tooltip>
      {modal && typeof document !== 'undefined' ? createPortal(modal, document.body) : null}
    </>
  );
}
