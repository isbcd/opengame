import { useMemo, useState } from 'react';
import { Button } from 'open-design-ui/button';
import { IconButton } from 'open-design-ui/icon-button';
import {
  CHANNEL_PLATFORM_CATALOG,
  type ChannelPlatform,
} from '../../../../shared/channels';
import {
  DEFAULT_PERSONAL_AGENT_PERSONA,
  type ManagedSessionSummary,
  type PersonalAgentActivityItem,
  type PersonalAgentMemoryScope,
  type PersonalAgentSessionAction,
  type PersonalAgentStateSnapshot,
} from '../../../../shared/personal-agent';
import { Select } from '../../components/ui/Select';
import { Tooltip } from '../../components/ui/Tooltip';
import { useI18n } from '../../i18n/I18n';
import { RemixIcon } from '../../icons/RemixIcons';
import { ChannelPlatformIcon } from '../ChannelPlatformIcon';
import { PersonalAgentAvatar, type AgentExpression } from '../PersonalAgentAvatar';
import { Toggle } from '../settingsPrimitives';

export type DrawerTab = 'activity' | 'sessions' | 'memory' | 'customize';

function sessionStateLabel(state: ManagedSessionSummary['state']): string {
  if (state === 'running') return 'Running';
  if (state === 'waiting') return 'Waiting';
  if (state === 'failed') return 'Failed';
  if (state === 'cancelled') return 'Cancelled';
  return 'Idle';
}

function activityStatusLabel(status: PersonalAgentActivityItem['status']): string {
  if (status === 'in_progress') return 'Working now';
  if (status === 'waiting') return 'Awaiting your input';
  if (status === 'failed') return 'Failed';
  return 'Task done';
}

function formatDividerTimestamp(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

function formatDayHeading(iso: string, t: (key: string) => string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startOfItem = new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  const diffDays = Math.round((startOfToday - startOfItem) / 86_400_000);
  if (diffDays === 0) return t('This day');
  if (diffDays === 1) return t('Prev day');
  return date.toLocaleDateString(undefined, { weekday: 'long', month: 'short', day: 'numeric' });
}

export type PersonalAgentDrawerProps = {
  displayName: string;
  isPaused: boolean;
  expression: AgentExpression;
  drawerTab: DrawerTab;
  onChangeTab: (tab: DrawerTab) => void;
  onClose: () => void;
  state: PersonalAgentStateSnapshot | null;
  connectedPlatforms: Map<ChannelPlatform, number>;
  busySessionId: string | null;
  nameDraft: string;
  onNameDraftChange: (value: string) => void;
  onRenameCommit: () => void;
  onTogglePaused: (paused: boolean) => void;
  onSavePersona: (persona: string) => Promise<void>;
  onChatToAdjustPersona: () => void;
  onSessionAction: (chatId: string, action: PersonalAgentSessionAction) => void;
  onOpenChat: (chatId: string) => void;
  onAddMemory: (scope: PersonalAgentMemoryScope, key: string, content: string) => Promise<boolean>;
  onDeleteMemory: (id: string) => void;
  onPickPlatform: (platform: ChannelPlatform) => void;
  onManageChannels: () => void;
  onCopyLink: (url: string) => void;
  onOpenInternal: (path: string) => void;
};

export function PersonalAgentDrawer({
  displayName,
  isPaused,
  expression,
  drawerTab,
  onChangeTab,
  onClose,
  state,
  connectedPlatforms,
  busySessionId,
  nameDraft,
  onNameDraftChange,
  onRenameCommit,
  onTogglePaused,
  onSavePersona,
  onChatToAdjustPersona,
  onSessionAction,
  onOpenChat,
  onAddMemory,
  onDeleteMemory,
  onPickPlatform,
  onManageChannels,
  onCopyLink,
  onOpenInternal,
}: PersonalAgentDrawerProps) {
  const { t } = useI18n();
  const [sessionSearch, setSessionSearch] = useState('');
  const [manualMemOpen, setManualMemOpen] = useState(false);
  const [memScope, setMemScope] = useState<PersonalAgentMemoryScope>('user_profile');
  const [memKey, setMemKey] = useState('');
  const [memContent, setMemContent] = useState('');
  const [memBusy, setMemBusy] = useState(false);

  const [editingPersona, setEditingPersona] = useState(false);
  const personaText = state?.profile.persona || DEFAULT_PERSONAL_AGENT_PERSONA;
  const [personaDraft, setPersonaDraft] = useState(personaText);
  const [personaBusy, setPersonaBusy] = useState(false);

  const activities = state?.activities ?? [];
  const savedOutputs = useMemo(() => {
    const out: Array<{
      key: string;
      title: string;
      url: string;
      internalPath?: string;
      icon: 'image-line' | 'file-video-line' | 'music-2-line' | 'slideshow-line' | 'file-text-line' | 'file-code-line' | 'external-link-line';
    }> = [];
    const seen = new Set<string>();
    const messages = state?.messages ?? [];
    for (let i = messages.length - 1; i >= 0 && out.length < 12; i -= 1) {
      const msg = messages[i]!;
      for (const art of msg.artifacts ?? []) {
        const internalPath = art.projectId
          ? art.kind === 'game-project'
            ? `/studios/game?game=${encodeURIComponent(art.projectId)}`
            : art.kind === 'design-project'
              ? `/design/projects/${encodeURIComponent(art.projectId)}`
              : art.kind === 'motion-project'
                ? `/editor/${encodeURIComponent(art.projectId)}`
                : undefined
          : undefined;
        const url = art.previewUrl || art.url || art.downloadUrl || internalPath;
        if (!url || seen.has(url)) continue;
        seen.add(url);
        const haystack = `${art.kind} ${art.title ?? ''} ${art.mimeType ?? ''}`;
        const icon = art.kind === 'asset-image' || art.mimeType?.startsWith('image/')
          ? 'image-line'
          : art.kind === 'asset-video' || art.kind === 'motion-export' || art.mimeType?.startsWith('video/')
            ? 'file-video-line'
            : art.kind === 'asset-audio' || art.mimeType?.startsWith('audio/')
              ? 'music-2-line'
              : /(ppt|pptx|presentation|slide|deck)/i.test(haystack)
                ? 'slideshow-line'
                : art.kind === 'game-project'
                  ? 'file-code-line'
                  : 'file-text-line';
        out.push({
          key: `art:${url}`,
          title: art.title || t('Saved file'),
          url,
          internalPath,
          icon,
        });
        if (out.length >= 12) break;
      }
      if (out.length >= 12) break;
      for (const link of msg.links ?? []) {
        if (link.internalPath?.startsWith('/agent/')) continue;
        if (!link.url || seen.has(link.url)) continue;
        seen.add(link.url);
        out.push({
          key: `link:${link.url}`,
          title: link.label,
          url: link.url,
          internalPath: link.internalPath,
          icon: 'external-link-line',
        });
        if (out.length >= 12) break;
      }
    }
    return out;
  }, [state?.messages, t]);

  const groupedActivities = useMemo(() => {
    const groups: Array<{ label: string; items: PersonalAgentActivityItem[] }> = [];
    for (const item of activities) {
      const label = formatDayHeading(item.updatedAt, t);
      const last = groups.at(-1);
      if (last && last.label === label) last.items.push(item);
      else groups.push({ label, items: [item] });
    }
    return groups;
  }, [activities, t]);

  const filteredSessions = useMemo(() => {
    const all = state?.sessions ?? [];
    const q = sessionSearch.trim().toLowerCase();
    if (!q) return all;
    return all.filter((s) =>
      s.title.toLowerCase().includes(q)
      || (s.previewText?.toLowerCase().includes(q) ?? false)
      || s.chatId.toLowerCase().includes(q),
    );
  }, [state?.sessions, sessionSearch]);

  const limits = state?.limits ?? {
    userProfileMaxChars: 1500,
    workingMemoryMaxChars: 2500,
    userProfileUsedChars: 0,
    workingMemoryUsedChars: 0,
  };
  const profilePct = Math.min(100, Math.round((limits.userProfileUsedChars / Math.max(1, limits.userProfileMaxChars)) * 100));
  const workingPct = Math.min(100, Math.round((limits.workingMemoryUsedChars / Math.max(1, limits.workingMemoryMaxChars)) * 100));

  const handleMemSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!memKey.trim() || !memContent.trim() || memBusy) return;
    setMemBusy(true);
    try {
      const ok = await onAddMemory(memScope, memKey.trim(), memContent.trim());
      if (ok) {
        setMemKey('');
        setMemContent('');
        setManualMemOpen(false);
      }
    } finally {
      setMemBusy(false);
    }
  };

  const handlePersonaCommit = async () => {
    if (!personaDraft.trim() || personaBusy) return;
    setPersonaBusy(true);
    try {
      await onSavePersona(personaDraft.trim());
      setEditingPersona(false);
    } finally {
      setPersonaBusy(false);
    }
  };

  return (
    <aside className="om-pa-drawer" aria-label={displayName}>
      <div className="om-pa-drawer-header">
        <div className="om-pa-drawer-top">
          <span className="om-pa-drawer-close">
            <Tooltip label={t('Close')} side="left">
              <IconButton
                icon={<RemixIcon name="close-line" size={15} />}
                aria-label={t('Close')}
                onClick={onClose}
              />
            </Tooltip>
          </span>
          <PersonalAgentAvatar decorative expression={expression} />
          <span className="om-pa-drawer-name">{displayName}</span>
          <span className="om-pa-drawer-sub">
            <span className="om-pa-state-dot" data-state={isPaused ? 'idle' : 'connected'} aria-hidden="true" />
            <span>{isPaused ? t('Paused') : t('Status active')}</span>
          </span>
        </div>

        <div className="om-pa-drawer-tabs" role="tablist">
          {([
            { id: 'activity', label: t('Activity'), desc: t('Recent background runs, memory saves, and channel events') },
            { id: 'sessions', label: t('Sessions'), desc: t('Browse, inspect, continue, or stop Work Agent tasks') },
            { id: 'memory', label: t('Memory'), desc: t('View and edit what {name} remembers about you', { name: displayName }) },
            { id: 'customize', label: t('Customize'), desc: t('Edit assistant name, persona, proactive updates, and connected apps') },
          ] as const).map((tab) => (
            <Tooltip key={tab.id} label={tab.label} description={tab.desc} side="bottom">
              <Button
                variant="plain"
                type="button"
                role="tab"
                aria-selected={drawerTab === tab.id}
                className="om-pa-drawer-tab"
                data-active={drawerTab === tab.id ? 'true' : undefined}
                onClick={() => onChangeTab(tab.id)}
              >
                {tab.label}
              </Button>
            </Tooltip>
          ))}
        </div>
      </div>

      {drawerTab === 'activity' && (
        <div className="om-pa-drawer-body">
          {savedOutputs.length > 0 && (
            <div className="om-pa-outputs-section">
              <div className="om-pa-day-heading">
                <Tooltip
                  label={t('Saved outputs')}
                  description={t('Open & copy links for generated images, videos, audio, decks, and projects')}
                  side="left"
                >
                  <span>{t('Saved outputs')}</span>
                </Tooltip>
              </div>
              <div className="om-pa-outputs-list">
                {savedOutputs.map((out) => (
                  <div key={out.key} className="om-pa-output-row">
                    <span className="om-pa-output-icon" aria-hidden="true">
                      <RemixIcon name={out.icon} size={14} />
                    </span>
                    <span className="om-pa-output-title">{out.title}</span>
                    <span className="om-pa-output-actions">
                      <Tooltip label={t('Copy link')} side="top">
                        <IconButton
                          className="om-pa-output-btn"
                          icon={<RemixIcon name="link" size={13} />}
                          aria-label={t('Copy link')}
                          onClick={() => onCopyLink(out.url)}
                        />
                      </Tooltip>
                      <Tooltip label={t('Open')} side="top">
                        {out.internalPath ? (
                          <IconButton
                            className="om-pa-output-btn"
                            icon={<RemixIcon name="arrow-right-up-line" size={13} />}
                            aria-label={t('Open')}
                            onClick={() => onOpenInternal(out.internalPath!)}
                          />
                        ) : (
                          <a
                            className="om-pa-output-link-btn"
                            href={out.url}
                            target="_blank"
                            rel="noopener noreferrer"
                            aria-label={t('Open')}
                          >
                            <RemixIcon name="external-link-line" size={13} />
                          </a>
                        )}
                      </Tooltip>
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}
          {groupedActivities.length === 0 ? (
            <div className="om-pa-drawer-empty">
              <span className="om-pa-drawer-empty-icon" aria-hidden="true">
                <RemixIcon name="sparkling-line" size={16} />
              </span>
              <p className="om-pa-muted-empty">{t('No activity yet')}</p>
            </div>
          ) : (
            groupedActivities.map((group) => (
              <div key={group.label} className="om-pa-day-group">
                <div className="om-pa-day-heading">{group.label}</div>
                {group.items.map((item) => (
                  <Button
                    key={item.id}
                    variant="plain"
                    type="button"
                    className="om-pa-activity-row"
                    onClick={() => {
                      if (item.chatId) onOpenChat(item.chatId);
                    }}
                  >
                    <span className="om-pa-activity-icon" data-kind={item.kind}>
                      {item.platform ? (
                        <ChannelPlatformIcon platform={item.platform} size={16} />
                      ) : (
                        <RemixIcon
                          name={
                            item.kind === 'memory'
                              ? 'brain-line'
                              : item.kind === 'schedule'
                                ? 'time-line'
                                : item.kind === 'publish'
                                  ? 'global-line'
                                  : item.kind === 'session'
                                    ? 'chat-1-line'
                                    : 'sparkling-line'
                          }
                          size={15}
                        />
                      )}
                    </span>
                    <span className="om-pa-activity-copy">
                      <span className="om-pa-activity-title">{item.title}</span>
                      <span className="om-pa-activity-status">
                        <span className="om-pa-state-dot" data-state={item.status} aria-hidden="true" />
                        <span>{t(activityStatusLabel(item.status))} · {formatDividerTimestamp(item.updatedAt)}</span>
                      </span>
                      {item.summary && <span className="om-pa-activity-summary">{item.summary}</span>}
                    </span>
                  </Button>
                ))}
              </div>
            ))
          )}
        </div>
      )}

      {drawerTab === 'sessions' && (
        <div className="om-pa-drawer-body">
          <div className="om-pa-search-wrap">
            <RemixIcon name="search-line" size={13} />
            <input
              type="text"
              data-panel-search-input
              value={sessionSearch}
              placeholder={t('Search sessions…')}
              onChange={(e) => setSessionSearch(e.target.value)}
            />
          </div>
          <div className="om-pa-list">
            {filteredSessions.length === 0 ? (
              <div className="om-pa-drawer-empty">
                <span className="om-pa-drawer-empty-icon" aria-hidden="true">
                  <RemixIcon name="chat-1-line" size={16} />
                </span>
                <p className="om-pa-muted-empty">{t('No sessions yet')}</p>
              </div>
            ) : (
              filteredSessions.map((s) => {
                const isFocused = state?.profile.activeWorkerChatId === s.chatId;
                const busy = busySessionId === s.chatId;
                return (
                  <div key={s.chatId} className="om-pa-session-row" data-focused={isFocused ? 'true' : undefined}>
                    <div className="om-pa-session-top">
                      <span className="om-pa-state-dot" data-state={s.state} aria-hidden="true" />
                      <span className="om-pa-session-title">{s.title}</span>
                    </div>
                    <div className="om-pa-session-meta">
                      <span>{t(sessionStateLabel(s.state))}</span>
                      {s.artifactCount > 0 && <span>· {s.artifactCount} {t('artifacts')}</span>}
                      {s.pendingApprovalCount > 0 && <span>· {s.pendingApprovalCount} {t('approval')}</span>}
                    </div>
                    <div className="om-pa-session-actions">
                      <Tooltip label={t('Inspect')} description={t('Show a summary of this task in the conversation')} side="top">
                        <Button variant="plain" type="button" className="om-pa-action-btn" disabled={busy} onClick={() => onSessionAction(s.chatId, 'inspect')}>
                          {t('Inspect')}
                        </Button>
                      </Tooltip>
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
                      {s.pendingApprovalCount > 0 && (
                        <Tooltip label={t('Approve step')} description={t('Allow this background task to proceed with the requested action')} side="top">
                          <Button variant="plain" type="button" className="om-pa-action-btn" data-tone="primary" disabled={busy} onClick={() => onSessionAction(s.chatId, 'approve')}>
                            {t('Approve')}
                          </Button>
                        </Tooltip>
                      )}
                      {s.state === 'running' && (
                        <Tooltip label={t('Stop task')} description={t('Cancel this running background task immediately')} side="top">
                          <Button variant="plain" type="button" className="om-pa-action-btn" data-tone="danger" disabled={busy} onClick={() => onSessionAction(s.chatId, 'stop')}>
                            {t('Stop')}
                          </Button>
                        </Tooltip>
                      )}
                      <Tooltip label={t('Open full task view')} description={t('Jump to the dedicated Work Agent workspace for this task')} side="top">
                        <Button variant="plain" type="button" className="om-pa-action-btn" onClick={() => onOpenChat(s.chatId)}>
                          {t('Open')}
                        </Button>
                      </Tooltip>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </div>
      )}

      {drawerTab === 'memory' && (
        <div className="om-pa-drawer-body">
          <div className="om-pa-drawer-card">
            <div className="om-pa-drawer-subhead">
              <span className="om-pa-drawer-hint">{t('Auto-saved from chat')}</span>
              <Tooltip label={manualMemOpen ? t('Close') : t('Add manually')} side="left">
                <IconButton
                  icon={<RemixIcon name={manualMemOpen ? 'close-line' : 'add-line'} size={14} />}
                  aria-label={t('Add manually')}
                  onClick={() => setManualMemOpen((prev) => !prev)}
                />
              </Tooltip>
            </div>

            <div className="om-pa-budget-group">
              <div className="om-pa-budget-row">
                <div className="om-pa-budget-label">
                  <span>{t('About you')}</span>
                  <span>{t('{used}/{max} chars', { used: limits.userProfileUsedChars, max: limits.userProfileMaxChars })}</span>
                </div>
                <div className="om-pa-budget-track">
                  <div className="om-pa-budget-fill" data-scope="user_profile" style={{ width: `${profilePct}%` }} />
                </div>
              </div>
              <div className="om-pa-budget-row">
                <div className="om-pa-budget-label">
                  <span>{t('Working notes')}</span>
                  <span>{t('{used}/{max} chars', { used: limits.workingMemoryUsedChars, max: limits.workingMemoryMaxChars })}</span>
                </div>
                <div className="om-pa-budget-track">
                  <div className="om-pa-budget-fill" data-scope="working_memory" style={{ width: `${workingPct}%` }} />
                </div>
              </div>
            </div>
          </div>

          {manualMemOpen && (
            <form className="om-pa-memory-form" onSubmit={(e) => void handleMemSubmit(e)}>
              <div className="om-pa-form-row" data-layout="split">
                <Select
                  label={t('Memory group')}
                  value={memScope}
                  onCommit={(val) => setMemScope(val as PersonalAgentMemoryScope)}
                  options={[
                    { value: 'user_profile', label: t('About you') },
                    { value: 'working_memory', label: t('Working notes') },
                  ]}
                />
                <input
                  type="text"
                  className="om-pa-field-input"
                  value={memKey}
                  placeholder={t('e.g. tone')}
                  aria-label={t('Label')}
                  onChange={(e) => setMemKey(e.target.value)}
                />
              </div>
              <div className="om-pa-form-row" data-layout="action">
                <input
                  type="text"
                  className="om-pa-field-input"
                  value={memContent}
                  placeholder={t('e.g. Reply concisely in Chinese')}
                  aria-label={t('Note')}
                  onChange={(e) => setMemContent(e.target.value)}
                />
                <Button variant="plain" type="submit" className="om-pa-save-btn" disabled={memBusy || !memKey.trim() || !memContent.trim()}>
                  {t('Save')}
                </Button>
              </div>
            </form>
          )}

          <div className="om-pa-list">
            {(state?.memories ?? []).length === 0 ? (
              <div className="om-pa-drawer-empty">
                <span className="om-pa-drawer-empty-icon" aria-hidden="true">
                  <RemixIcon name="brain-line" size={16} />
                </span>
                <p className="om-pa-muted-empty">{t('No saved notes yet')}</p>
              </div>
            ) : (
              (state?.memories ?? []).map((item) => (
                <div key={item.id} className="om-pa-memory-item">
                  <div className="om-pa-memory-copy">
                    <div className="om-pa-memory-head">
                      <span className="om-pa-memory-scope" data-scope={item.scope}>
                        {item.scope === 'user_profile' ? t('About you') : t('Working notes')}
                      </span>
                      <span className="om-pa-memory-key">{item.key}</span>
                      {item.origin === 'auto' && <span className="om-pa-auto-badge">{t('Auto saved')}</span>}
                    </div>
                    <span className="om-pa-memory-content">{item.content}</span>
                  </div>
                  <Tooltip label={t('Remove note')} side="left">
                    <IconButton
                      icon={<RemixIcon name="delete-bin-line" size={13} />}
                      aria-label={t('Remove note')}
                      onClick={() => onDeleteMemory(item.id)}
                    />
                  </Tooltip>
                </div>
              ))
            )}
          </div>
        </div>
      )}

      {drawerTab === 'customize' && (
        <div className="om-pa-drawer-body">
          {/* Muse-style warm Persona card editable directly or via chat */}
          <div className="om-pa-setting-card om-pa-persona-card">
            <div className="om-pa-setting-row">
              <span className="om-pa-setting-label">{t('Persona')}</span>
              <Tooltip label={editingPersona ? t('Close') : t('Edit persona')} side="left">
                <IconButton
                  icon={<RemixIcon name={editingPersona ? 'close-line' : 'edit-line'} size={13} />}
                  aria-label={t('Edit persona')}
                  onClick={() => {
                    setPersonaDraft(personaText);
                    setEditingPersona((prev) => !prev);
                  }}
                />
              </Tooltip>
            </div>
            {editingPersona ? (
              <div className="om-pa-persona-editor">
                <textarea
                  className="om-pa-sched-textarea"
                  rows={4}
                  value={personaDraft}
                  aria-label={t('Persona')}
                  onChange={(e) => setPersonaDraft(e.target.value)}
                />
                <div className="om-pa-persona-editor-foot">
                  <Button
                    variant="plain"
                    type="button"
                    className="om-pa-save-btn"
                    disabled={personaBusy || !personaDraft.trim()}
                    onClick={() => void handlePersonaCommit()}
                  >
                    {t('Save')}
                  </Button>
                </div>
              </div>
            ) : (
              <p className="om-pa-persona-prose">{personaText}</p>
            )}
            <Tooltip label={t('Chat to adjust persona')} description={t('Change how {name} responds in chat', { name: displayName })} side="left">
              <Button
                variant="plain"
                type="button"
                className="om-pa-persona-chat-btn"
                onClick={onChatToAdjustPersona}
              >
                <RemixIcon name="chat-1-line" size={13} />
                <span>{t('Chat to adjust persona')}</span>
              </Button>
            </Tooltip>
          </div>

          <div className="om-pa-setting-card">
            <span className="om-pa-setting-label">{t('Assistant name')}</span>
            <input
              type="text"
              className="om-pa-field-input"
              value={nameDraft}
              aria-label={t('Edit assistant name')}
              onChange={(e) => onNameDraftChange(e.target.value)}
              onBlur={onRenameCommit}
              onKeyDown={(e) => {
                if (e.key === 'Enter') e.currentTarget.blur();
              }}
            />
          </div>

          <div className="om-pa-setting-card">
            <div className="om-pa-setting-row">
              <span className="om-pa-setting-label">{t('Proactive updates')}</span>
              <Toggle
                label={t('Proactive updates')}
                checked={!isPaused}
                onChange={(checked) => onTogglePaused(!checked)}
              />
            </div>
          </div>

          <div className="om-pa-setting-card">
            <span className="om-pa-setting-label">{t('Connected messaging apps')}</span>
            <div className="om-pa-list">
              {CHANNEL_PLATFORM_CATALOG.map((spec) => {
                const count = connectedPlatforms.get(spec.id) ?? 0;
                return (
                  <Button
                    key={spec.id}
                    variant="plain"
                    type="button"
                    className="om-pa-ch-row"
                    onClick={() => onPickPlatform(spec.id)}
                  >
                    <span className="om-pa-ch-row-lead">
                      <ChannelPlatformIcon platform={spec.id} size={18} badge />
                      <span>{spec.name}</span>
                    </span>
                    <span className="om-pa-ch-row-meta" data-connected={count > 0 ? 'true' : undefined}>
                      {count > 0 ? (
                        <>
                          <span className="om-pa-state-dot" data-state="connected" aria-hidden="true" />
                          <span>{t('Connected')}</span>
                        </>
                      ) : (
                        <span>{t('Not connected')}</span>
                      )}
                    </span>
                  </Button>
                );
              })}
            </div>
            <Tooltip label={t('Manage all channels')} description={t('Connect Feishu, Discord, WeChat, QQ, Telegram, or Slack bots')} side="left">
              <Button variant="plain" type="button" className="om-pa-ch-manage-btn" onClick={onManageChannels}>
                <span>{t('Manage all channels')}</span>
                <RemixIcon name="arrow-right-s-line" size={14} />
              </Button>
            </Tooltip>
          </div>
        </div>
      )}
    </aside>
  );
}
