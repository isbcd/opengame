import { Fragment, type RefObject } from 'react';
import { Button } from 'open-design-ui/button';
import type {
  PersonalAgentActionButton,
  PersonalAgentMessage,
  PersonalAgentMessageReplyRef,
} from '../../../../shared/personal-agent';
import { useI18n } from '../../i18n/I18n';
import { RemixIcon } from '../../icons/RemixIcons';
import { OdiMiniIcon } from '../PersonalAgentAvatar';
import { SettingsLoading } from '../settingsPrimitives';
import type { DrawerTab } from './PersonalAgentDrawer';
import { PersonalAgentMessageBubble } from './PersonalAgentMessageBubble';
import { formatDividerTimestamp } from './drawerHelpers';
import {
  formatMessageFullTime,
  formatMessageHoverTime,
  navigateInternal,
  shouldShowTimestamp,
  type MainView,
} from './personalAgentHelpers';

type PersonalAgentChatStreamProps = {
  streamRef: RefObject<HTMLDivElement | null>;
  loading: boolean;
  hasState: boolean;
  messages: PersonalAgentMessage[];
  pendingUserText: string | null;
  pendingReplyTo: PersonalAgentMessageReplyRef | null;
  pendingBaselineCount: number;
  hasMoreOlder: boolean;
  loadingOlder: boolean;
  olderRemainingCount: number;
  displayName: string;
  highlightedMsgId: string | null;
  copiedMsgId: string | null;
  savedMsgId: string | null;
  activeWorkerChatId: string | null;
  busySessionId: string | null;
  sending: boolean;
  onOpenDrawerTo: (tab: DrawerTab) => void;
  onSelectMainView: (view: MainView) => void;
  onSetComposerText: (text: string) => void;
  onLoadOlderMessages: () => void;
  onCopyMessage: (msg: PersonalAgentMessage) => void;
  onCopyCode: (code: string) => void;
  onToggleReaction: (msgId: string, emoji: string) => void;
  onReplyMessage: (msg: PersonalAgentMessage) => void;
  onJumpToMessage: (msgId: string) => void;
  onReuseMessage: (text: string) => void;
  onResendMessage: (text: string) => void;
  onSaveMessageToMemory: (msg: PersonalAgentMessage) => void;
  onActionButton: (btn: PersonalAgentActionButton) => void;
  onCopyLink: (url: string) => void;
};

export function PersonalAgentChatStream({
  streamRef,
  loading,
  hasState,
  messages,
  pendingUserText,
  pendingReplyTo,
  pendingBaselineCount,
  hasMoreOlder,
  loadingOlder,
  olderRemainingCount,
  displayName,
  highlightedMsgId,
  copiedMsgId,
  savedMsgId,
  activeWorkerChatId,
  busySessionId,
  sending,
  onOpenDrawerTo,
  onSelectMainView,
  onSetComposerText,
  onLoadOlderMessages,
  onCopyMessage,
  onCopyCode,
  onToggleReaction,
  onReplyMessage,
  onJumpToMessage,
  onReuseMessage,
  onResendMessage,
  onSaveMessageToMemory,
  onActionButton,
  onCopyLink,
}: PersonalAgentChatStreamProps) {
  const { t, locale } = useI18n();

  const pendingAlreadyPersisted = Boolean(
    sending
      && pendingUserText
      && messages
        .slice(pendingBaselineCount)
        .some((m) => m.role === 'user' && m.text.trim() === pendingUserText.trim()),
  );

  return (
    <div className="om-pa-stream-scroll" ref={streamRef} role="log" aria-live="polite">
      <div className="om-pa-column">
        {loading && !hasState ? (
          <SettingsLoading />
        ) : messages.length === 0 && !pendingUserText ? (
          <div className="om-pa-empty">
            <p className="om-pa-empty-desc">
              {t('One personal thread across Web and every connected messaging app. Create across Design, Motion, and Game Studios with continuous memory.')}
            </p>
            <div className="om-pa-starters">
              <Button variant="plain" type="button" className="om-pa-chip-btn" onClick={() => onOpenDrawerTo('activity')}>
                <RemixIcon name="sparkling-line" size={13} />
                {t('Activity')}
              </Button>
              <Button variant="plain" type="button" className="om-pa-chip-btn" onClick={() => onSelectMainView('schedules')}>
                <RemixIcon name="time-line" size={13} />
                {t('Follow up')}
              </Button>
              <Button variant="plain" type="button" className="om-pa-chip-btn" onClick={() => onOpenDrawerTo('memory')}>
                <RemixIcon name="brain-line" size={13} />
                {t('Memory')}
              </Button>
              <Button
                variant="plain"
                type="button"
                className="om-pa-chip-btn"
                onClick={() => onSetComposerText(t('Create a retro arcade game'))}
              >
                <RemixIcon name="add-line" size={13} />
                {t('Create a retro arcade game')}
              </Button>
            </div>
          </div>
        ) : (
          <>
            {hasMoreOlder && (
              <div className="om-pa-load-older-wrap">
                <Button
                  variant="plain"
                  type="button"
                  className="om-pa-load-older-btn"
                  disabled={loadingOlder}
                  onClick={onLoadOlderMessages}
                >
                  <RemixIcon name="history-line" size={13} />
                  <span>
                    {loadingOlder
                      ? t('Loading earlier messages…')
                      : olderRemainingCount > 0
                        ? t('Load earlier messages ({count})', { count: olderRemainingCount })
                        : t('Load earlier messages')}
                  </span>
                </Button>
              </div>
            )}
            {messages.map((msg, idx) => {
              const prevMsg = messages[idx - 1];
              const nextMsg = messages[idx + 1];
              const showTime = shouldShowTimestamp(prevMsg, msg);
              const groupedPrev = Boolean(prevMsg && !showTime && prevMsg.role === msg.role);
              const groupedNext = Boolean(nextMsg && !shouldShowTimestamp(msg, nextMsg) && nextMsg.role === msg.role);
              return (
                <Fragment key={msg.id}>
                  {showTime && (
                    <div className="om-pa-time-divider">{formatDividerTimestamp(msg.createdAt, locale)}</div>
                  )}
                  <PersonalAgentMessageBubble
                    msg={msg}
                    assistantName={displayName}
                    groupedPrev={groupedPrev}
                    groupedNext={groupedNext}
                    highlighted={highlightedMsgId === msg.id}
                    isCopied={copiedMsgId === msg.id}
                    isSaved={savedMsgId === msg.id}
                    activeWorkerChatId={activeWorkerChatId}
                    busySessionId={busySessionId}
                    sending={sending}
                    onCopy={onCopyMessage}
                    onCopyCode={onCopyCode}
                    onToggleReaction={onToggleReaction}
                    onReply={onReplyMessage}
                    onJumpToMessage={onJumpToMessage}
                    onReuse={onReuseMessage}
                    onResend={onResendMessage}
                    onSaveToMemory={onSaveMessageToMemory}
                    onActionButton={onActionButton}
                    onNavigateInternal={navigateInternal}
                    onCopyLink={onCopyLink}
                    formatHoverTime={(iso) => formatMessageHoverTime(iso, locale)}
                    formatFullTime={(iso) => formatMessageFullTime(iso, locale)}
                  />
                </Fragment>
              );
            })}
          </>
        )}
        {sending && pendingUserText && (
          <>
            {!pendingAlreadyPersisted && (
              <div className="om-pa-msg-row om-pa-msg-pending" data-role="user">
                <div className="om-pa-msg-stage" data-role="user">
                  <div className="om-pa-msg-bubble-wrap" data-role="user">
                    <article className="om-pa-msg" data-role="user" data-pending="true">
                      {pendingReplyTo && (
                        <div className="om-pa-msg-quote om-pa-msg-quote-static">
                          <span className="om-pa-msg-quote-bar" aria-hidden="true" />
                          <span className="om-pa-msg-quote-copy">
                            <span className="om-pa-msg-quote-sender">
                              {pendingReplyTo.role === 'user' ? t('You') : displayName}
                            </span>
                            <span className="om-pa-msg-quote-text">{pendingReplyTo.preview}</span>
                          </span>
                        </div>
                      )}
                      <p className="om-pa-msg-text">{pendingUserText}</p>
                    </article>
                  </div>
                </div>
                <div className="om-pa-msg-meta-bar om-pa-msg-meta-visible" data-role="user">
                  <span className="om-pa-msg-time">{t('Sending…')}</span>
                </div>
              </div>
            )}
            <div className="om-pa-msg-row om-pa-typing-row" data-role="assistant">
              <div className="om-pa-msg-stage" data-role="assistant">
                <span className="om-pa-msg-avatar-slot om-pa-typing-avatar" aria-hidden="true">
                  <OdiMiniIcon size={24} mood="working" />
                </span>
                <div className="om-pa-msg-bubble-wrap" data-role="assistant">
                  <article
                    className="om-pa-msg om-pa-msg-thinking"
                    data-role="assistant"
                    role="status"
                    aria-live="polite"
                  >
                    <span className="om-pa-thinking-dots" aria-hidden="true">
                      <span />
                      <span />
                      <span />
                    </span>
                    <span className="om-pa-thinking-label">
                      {t('{name} is replying…', { name: displayName })}
                    </span>
                  </article>
                </div>
              </div>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
