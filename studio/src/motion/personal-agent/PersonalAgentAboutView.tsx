import { Button } from 'open-design-ui/button';
import {
  CHANNEL_PLATFORM_CATALOG,
  type ChannelPlatform,
} from '../../../../shared/channels';
import type {
  ManagedSessionSummary,
  PersonalAgentSessionAction,
  PersonalAgentWorkspaceSummary,
} from '../../../../shared/personal-agent';
import { Tooltip } from '../../components/ui/Tooltip';
import { useI18n } from '../../i18n/I18n';
import { RemixIcon } from '../../icons/RemixIcons';
import { ChannelPlatformIcon } from '../ChannelPlatformIcon';

export type PersonalAgentAboutViewProps = {
  memoryDigest: string;
  workspaceSummary: PersonalAgentWorkspaceSummary;
  sessions: ManagedSessionSummary[];
  activeWorkerChatId?: string | null;
  connectedPlatforms: Map<ChannelPlatform, number>;
  busySessionId: string | null;
  onOpenMemoryDrawer: () => void;
  onOpenSessionsDrawer: () => void;
  onSessionAction: (chatId: string, action: PersonalAgentSessionAction) => void;
  onOpenChat: (chatId: string) => void;
  onConnectPlatform: (platform: ChannelPlatform) => void;
};

export function PersonalAgentAboutView({
  memoryDigest,
  workspaceSummary,
  sessions,
  activeWorkerChatId,
  connectedPlatforms,
  busySessionId,
  onOpenMemoryDrawer,
  onOpenSessionsDrawer,
  onSessionAction,
  onOpenChat,
  onConnectPlatform,
}: PersonalAgentAboutViewProps) {
  const { t } = useI18n();

  return (
    <div className="om-pa-view-scroll">
      <div className="om-pa-view-column">
        <div className="om-pa-view-head">
          <div className="om-pa-view-head-copy">
            <h2 className="om-pa-view-title">{t('About you')}</h2>
            <p className="om-pa-view-sub">{t('The better I know you, the more I can help')}</p>
          </div>
        </div>

        {/* Muse-style Memory Summary narrative card */}
        <Tooltip label={t('Memory summary')} description={t('Open memory panel to view or edit notes')} side="top">
          <Button
            variant="plain"
            type="button"
            className="om-pa-digest-card"
            onClick={onOpenMemoryDrawer}
          >
            <div className="om-pa-digest-head">
              <span className="om-pa-digest-title">{t('Memory summary')}</span>
              <RemixIcon name="arrow-right-s-line" size={16} />
            </div>
            <p className="om-pa-digest-body">{memoryDigest}</p>
          </Button>
        </Tooltip>

        {/* AI Creative Suite Work Agent overview (Apple Health-style 3-metric grid) */}
        <section className="om-pa-about-card">
          <div className="om-pa-about-card-head">
            <span className="om-pa-about-card-title">
              <RemixIcon name="sparkling-line" size={15} />
              <span>{t('Work Agent overview')}</span>
            </span>
            <Tooltip label={t('Activity')} description={t('Open the full list of Work Agent tasks')} side="top">
              <Button variant="plain" type="button" className="om-pa-inline-link-btn" onClick={onOpenSessionsDrawer}>
                <span>{t('Activity')}</span>
                <RemixIcon name="arrow-right-s-line" size={14} />
              </Button>
            </Tooltip>
          </div>
          <div className="om-pa-kpi-grid">
            <Tooltip label={t('Active sessions')} description={t('Running or paused Work Agent tasks')} side="top">
              <div className="om-pa-kpi-tile" data-tone="blue">
                <span className="om-pa-kpi-label">{t('Active sessions')}</span>
                <span className="om-pa-kpi-value">{workspaceSummary.activeSessions}</span>
              </div>
            </Tooltip>
            <Tooltip label={t('Created outputs')} description={t('Total deliverables generated across tasks')} side="top">
              <div className="om-pa-kpi-tile" data-tone="green">
                <span className="om-pa-kpi-label">{t('Created outputs')}</span>
                <span className="om-pa-kpi-value">{workspaceSummary.totalArtifacts}</span>
              </div>
            </Tooltip>
            <Tooltip label={t('Needs approval')} description={t('Tasks waiting for your confirmation')} side="top">
              <div className="om-pa-kpi-tile" data-tone="amber">
                <span className="om-pa-kpi-label">{t('Needs approval')}</span>
                <span className="om-pa-kpi-value">{workspaceSummary.pendingApprovals}</span>
              </div>
            </Tooltip>
          </div>

          {sessions.length > 0 && (
            <div className="om-pa-about-session-list">
              {sessions.slice(0, 3).map((s) => {
                const busy = busySessionId === s.chatId;
                const isFocused = activeWorkerChatId === s.chatId;
                return (
                  <div key={s.chatId} className="om-pa-about-session-row">
                    <div className="om-pa-about-session-lead">
                      <span className="om-pa-state-dot" data-state={s.state} aria-hidden="true" />
                      <span className="om-pa-about-session-title">{s.title}</span>
                    </div>
                    <div className="om-pa-about-session-actions">
                      {s.pendingApprovalCount > 0 && (
                        <Tooltip label={t('Approve step')} description={t('Allow this background task to proceed with the requested action')} side="top">
                          <Button
                            variant="plain"
                            type="button"
                            className="om-pa-action-btn"
                            data-tone="primary"
                            disabled={busy}
                            onClick={() => onSessionAction(s.chatId, 'approve')}
                          >
                            {t('Approve')}
                          </Button>
                        </Tooltip>
                      )}
                      <Tooltip
                        label={isFocused ? t('Current active task') : t('Set as current task')}
                        description={
                          isFocused
                            ? t('Your next messages here will continue this task. Click × above the input box to clear.')
                            : t('Pin this task above the input box so your next messages automatically continue it')
                        }
                        side="top"
                      >
                        <Button
                          variant="plain"
                          type="button"
                          className="om-pa-action-btn"
                          data-active={isFocused ? 'true' : undefined}
                          disabled={busy || isFocused}
                          onClick={() => onSessionAction(s.chatId, 'focus')}
                        >
                          {isFocused && <RemixIcon name="check-line" size={12} />}
                          {isFocused ? t('Current task') : t('Continue here')}
                        </Button>
                      </Tooltip>
                      <Tooltip label={t('Open full task view')} description={t('Jump to the dedicated Work Agent workspace for this task')} side="top">
                        <Button
                          variant="plain"
                          type="button"
                          className="om-pa-action-btn"
                          onClick={() => onOpenChat(s.chatId)}
                        >
                          {t('Open')}
                        </Button>
                      </Tooltip>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>

        {/* Connected messaging apps & context */}
        <section className="om-pa-about-card">
          <div className="om-pa-about-card-head">
            <span className="om-pa-about-card-title">
              <RemixIcon name="plug-line" size={15} />
              <span>{t('Connected context')}</span>
            </span>
          </div>
          <div className="om-pa-inline-connectors">
            {CHANNEL_PLATFORM_CATALOG.map((spec) => {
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
                    <ChannelPlatformIcon platform={spec.id} size={20} badge />
                    <span className="om-pa-connector-name">{t(spec.name)}</span>
                  </span>
                  <span className="om-pa-connector-cta" data-connected={count > 0 ? 'true' : undefined}>
                    {count > 0 ? (
                      <>
                        <span className="om-pa-state-dot" data-state="connected" aria-hidden="true" />
                        <span>{t('Connected')}</span>
                      </>
                    ) : (
                      <>
                        <span>{t('Connect app')}</span>
                        <RemixIcon name="arrow-right-s-line" size={14} />
                      </>
                    )}
                  </span>
                </Button>
              );
            })}
          </div>
        </section>
      </div>
    </div>
  );
}
