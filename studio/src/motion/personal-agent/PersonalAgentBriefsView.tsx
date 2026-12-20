import { Button } from 'open-design-ui/button';
import { IconButton } from 'open-design-ui/icon-button';
import {
  CHANNEL_PLATFORM_CATALOG,
  type ChannelPlatform,
} from '../../../../shared/channels';
import type {
  PersonalAgentBriefFeedback,
  PersonalAgentBriefItem,
} from '../../../../shared/personal-agent';
import { Tooltip } from '../../components/ui/Tooltip';
import { useI18n } from '../../i18n/I18n';
import { RemixIcon } from '../../icons/RemixIcons';
import { ChannelPlatformIcon } from '../ChannelPlatformIcon';

export type PersonalAgentBriefsViewProps = {
  briefs: PersonalAgentBriefItem[];
  enabledChannelCount: number;
  connectedPlatforms: Map<ChannelPlatform, number>;
  busySessionId: string | null;
  onAction: (item: PersonalAgentBriefItem) => void;
  onFeedback: (briefId: string, feedback: PersonalAgentBriefFeedback) => void;
  onConnectPlatform: (platform: ChannelPlatform) => void;
  onOpenChannels: () => void;
};

function briefIcon(kind: PersonalAgentBriefItem['kind']) {
  if (kind === 'approval') return 'time-line' as const;
  if (kind === 'publish_ready') return 'global-line' as const;
  if (kind === 'draft_followup') return 'chat-1-line' as const;
  return 'sparkling-line' as const;
}

export function PersonalAgentBriefsView({
  briefs,
  enabledChannelCount,
  connectedPlatforms,
  busySessionId,
  onAction,
  onFeedback,
  onConnectPlatform,
  onOpenChannels,
}: PersonalAgentBriefsViewProps) {
  const { t } = useI18n();

  return (
    <div className="om-pa-view-scroll">
      <div className="om-pa-view-column">
        <div className="om-pa-view-head">
          <div className="om-pa-view-head-copy">
            <h2 className="om-pa-view-title">{t('Picked for you')}</h2>
            <p className="om-pa-view-sub">{t('Things I watch for you')}</p>
          </div>
        </div>

        {enabledChannelCount === 0 && (
          <section className="om-pa-brief-card">
            <div className="om-pa-brief-meta">
              <span className="om-pa-brief-badge">
                <RemixIcon name="plug-line" size={13} />
                <span>{t('Connected context')}</span>
              </span>
              <span className="om-pa-brief-time">{t('New')}</span>
            </div>
            <h3 className="om-pa-brief-title">{t('Chat from your favorite messaging apps')}</h3>
            <p className="om-pa-brief-body">
              {t('Connect Feishu, WeChat, Discord, QQ, Telegram, or Slack')}
            </p>
            <div className="om-pa-inline-connectors">
              {CHANNEL_PLATFORM_CATALOG.slice(0, 4).map((spec) => {
                const count = connectedPlatforms.get(spec.id) ?? 0;
                return (
                  <Button
                    key={spec.id}
                    variant="plain"
                    type="button"
                    className="om-pa-connector-row"
                    onClick={() => onConnectPlatform(spec.id)}
                  >
                    <span className="om-pa-ch-row-lead">
                      <ChannelPlatformIcon platform={spec.id} size={22} badge />
                      <span className="om-pa-connector-name">{spec.name}</span>
                    </span>
                    <span className="om-pa-connector-cta" data-connected={count > 0 ? 'true' : undefined}>
                      <span>{count > 0 ? t('Connected') : t('Connect app')}</span>
                      <RemixIcon name="arrow-right-s-line" size={14} />
                    </span>
                  </Button>
                );
              })}
            </div>
            <div className="om-pa-brief-foot">
              <Button variant="plain" type="button" className="om-pa-action-btn" onClick={onOpenChannels}>
                {t('Manage all channels')}
              </Button>
            </div>
          </section>
        )}

        {briefs.length === 0 ? (
          <div className="om-pa-view-empty">
            <RemixIcon name="sparkling-line" size={20} />
            <p>{t('No alerts yet')}</p>
          </div>
        ) : (
          briefs.map((item) => {
            const isBusy = Boolean(item.chatId && busySessionId === item.chatId);
            return (
              <section key={item.id} className="om-pa-brief-card" data-kind={item.kind}>
                <div className="om-pa-brief-meta">
                  <span className="om-pa-brief-badge" data-kind={item.kind}>
                    <RemixIcon name={briefIcon(item.kind)} size={13} />
                    <span>{item.badge ? t(item.badge) : t('Picked for you')}</span>
                  </span>
                  <div className="om-pa-brief-meta-right">
                    {item.timestampLabel && (
                      <span className="om-pa-brief-time">{item.timestampLabel}</span>
                    )}
                    <Tooltip label={t('Dismiss card')} description={t('Hide this suggestion card')} side="top">
                      <IconButton
                        icon={<RemixIcon name="close-line" size={13} />}
                        aria-label={t('Dismiss card')}
                        onClick={() => onFeedback(item.id, 'dismiss')}
                      />
                    </Tooltip>
                  </div>
                </div>
                <h3 className="om-pa-brief-title">{item.title}</h3>
                <p className="om-pa-brief-body">{item.body}</p>
                <div className="om-pa-brief-foot">
                  {item.actionLabel && (
                    <Tooltip
                      label={t(item.actionLabel)}
                      description={item.actionKind === 'open' ? t('Jump to the dedicated Work Agent workspace for this task') : undefined}
                      side="top"
                    >
                      <Button
                        variant="plain"
                        type="button"
                        className="om-pa-action-btn"
                        data-tone={item.kind === 'approval' ? 'primary' : undefined}
                        disabled={isBusy}
                        onClick={() => onAction(item)}
                      >
                        <RemixIcon name={item.actionKind === 'open' ? 'arrow-right-up-line' : 'sparkling-line'} size={12} />
                        <span>{t(item.actionLabel)}</span>
                      </Button>
                    </Tooltip>
                  )}
                  <div className="om-pa-feedback-group">
                    <Tooltip label={t('Helpful')} description={t('Mark this suggestion as useful')} side="top">
                      <IconButton
                        icon={<RemixIcon name={item.feedback === 'up' ? 'thumb-up-fill' : 'thumb-up-line'} size={13} />}
                        aria-label={t('Helpful')}
                        aria-pressed={item.feedback === 'up'}
                        onClick={() => onFeedback(item.id, 'up')}
                      />
                    </Tooltip>
                    <Tooltip label={t('Not relevant')} description={t('Show fewer suggestions like this')} side="top">
                      <IconButton
                        icon={<RemixIcon name={item.feedback === 'down' ? 'thumb-down-fill' : 'thumb-down-line'} size={13} />}
                        aria-label={t('Not relevant')}
                        aria-pressed={item.feedback === 'down'}
                        onClick={() => onFeedback(item.id, 'down')}
                      />
                    </Tooltip>
                  </div>
                </div>
              </section>
            );
          })
        )}
      </div>
    </div>
  );
}
