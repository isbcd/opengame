import { Button } from 'open-design-ui/button';
import type { ChannelPairingRecord, ChannelSummary } from '../../../../shared/channels';
import { useI18n } from '../../i18n/I18n';
import { RemixIcon } from '../../icons/RemixIcons';
import { ChannelPlatformIcon } from '../ChannelPlatformIcon';
import { Toggle } from '../settingsPrimitives';
import { ChannelErrorAlert } from './ChannelErrorAlert';
import {
  buildDiscordBotInviteUrl,
  CLOUD_PLATFORM_BY_ID,
  statusLabel,
  statusTone,
} from './channelSettingsConfig';

export type ChannelSavedCardProps = {
  channel: ChannelSummary;
  busy: boolean;
  savedTestError?: { message: string; code?: string; httpStatus?: number } | null;
  pairingsOpen: boolean;
  confirmingDelete: boolean;
  pairings: ChannelPairingRecord[];
  pairingsLoading: boolean;
  pairingsError: string | null;
  decidingPairingId: string | null;
  creatingInvite: boolean;
  lastInviteCode: string | null;
  onToggleEnabled: (channel: ChannelSummary, enabled: boolean) => Promise<void>;
  onTestSaved: (channel: ChannelSummary) => Promise<void>;
  onTogglePairings: (channelId: string) => Promise<void>;
  onOpenEdit: (channel: ChannelSummary) => void;
  onRequestDelete: (channelId: string) => void;
  onCancelDelete: () => void;
  onConfirmDelete: (channel: ChannelSummary) => Promise<void>;
  onCreateInvite: (channelId: string) => Promise<void>;
  onDecidePairing: (channelId: string, pairingId: string, approved: boolean) => Promise<void>;
  onCopyText: (text: string, feedback: string) => Promise<void>;
};

const PAIRING_ROLE_LABELS: Record<string, string> = {
  owner: 'Owner',
  collaborator: 'Collaborator',
  member: 'Member',
};

export function ChannelSavedCard({
  channel,
  busy,
  savedTestError,
  pairingsOpen,
  confirmingDelete,
  pairings,
  pairingsLoading,
  pairingsError,
  decidingPairingId,
  creatingInvite,
  lastInviteCode,
  onToggleEnabled,
  onTestSaved,
  onTogglePairings,
  onOpenEdit,
  onRequestDelete,
  onCancelDelete,
  onConfirmDelete,
  onCreateInvite,
  onDecidePairing,
  onCopyText,
}: ChannelSavedCardProps) {
  const { t } = useI18n();
  const spec = CLOUD_PLATFORM_BY_ID[channel.platform];
  const tone = statusTone(channel);
  const displayChannelName = channel.name === spec.name ? t(spec.name) : channel.name;
  const fieldLabelByKey = new Map<string, string>(spec.fields.map((field) => [field.key, field.label]));
  const botMeta = channel.botIdentity?.botName || channel.botIdentity?.botUsername
    ? `${channel.botIdentity.botName || channel.botIdentity.botUsername}${channel.botIdentity.teamName ? ` · ${channel.botIdentity.teamName}` : ''}`
    : (displayChannelName !== t(spec.name) ? t(spec.name) : null);
  const discordInviteUrl = channel.platform === 'discord'
    ? buildDiscordBotInviteUrl(channel.botIdentity?.botId)
    : null;
  const ownerClaimCode = channel.ownerClaimCode?.code ?? null;

  return (
    <article className="om-channel-saved-card" data-platform={channel.platform}>
      <div className="om-channel-saved-head">
        <div className="om-channel-saved-identity">
          <ChannelPlatformIcon platform={channel.platform} size={20} badge badgeSize={36} />
          <div className="om-channel-saved-copy">
            <div className="om-channel-saved-title-row">
              <h3>{displayChannelName}</h3>
              <span className="om-channel-status-pill" data-tone={tone}>
                <span className="om-channel-status-dot" aria-hidden="true" />
                <span>{t(statusLabel(tone))}</span>
              </span>
            </div>
            {botMeta && <p className="om-channel-saved-meta">{botMeta}</p>}
          </div>
        </div>

        <div className="om-channel-saved-controls">
          <Toggle
            label={channel.enabled ? t('Disable channel') : t('Enable channel')}
            checked={channel.enabled}
            disabled={busy}
            onChange={(checked) => void onToggleEnabled(channel, checked)}
          />
        </div>
      </div>

      {ownerClaimCode && (
        <div className="om-channel-owner-claim" role="status">
          <div className="om-channel-owner-claim-copy">
            <RemixIcon name="shield-check-line" size={15} className="om-channel-owner-claim-icon" />
            <div>
              <strong>{t('One-time pairing code')}</strong>
              <p>{t('Send this code to your bot in DM to link your account automatically (valid for 24h).')}</p>
            </div>
          </div>
          <div className="om-channel-owner-claim-actions">
            <code className="om-channel-owner-claim-code">{ownerClaimCode}</code>
            <Button
              variant="plain"
              type="button"
              className="om-channels-tonal-btn"
              onClick={() => void onCopyText(ownerClaimCode, t('Pairing code copied'))}
            >
              <RemixIcon name="file-copy-line" size={13} />
              <span>{t('Copy pairing code')}</span>
            </Button>
          </div>
        </div>
      )}

      <div className="om-channel-credentials-summary">
        <span className="om-channel-meta-label">{t('Configured credentials')}</span>
        <div className="om-channel-credential-chips">
          {channel.credentials.configuredFields.length > 0 ? (
            channel.credentials.configuredFields.map((fieldKey) => {
              const labelKey = fieldLabelByKey.get(fieldKey);
              return (
                <span key={fieldKey} className="om-channel-configured-pill">
                  <span>{labelKey ? t(labelKey) : fieldKey}</span>
                  {channel.credentials.hints?.[fieldKey] && (
                    <code>{channel.credentials.hints[fieldKey]}</code>
                  )}
                </span>
              );
            })
          ) : (
            <span className="om-muted">{t('No credentials saved')}</span>
          )}
        </div>
      </div>

      <div className="om-channel-binding-summary">
        <span>
          <RemixIcon name="user-3-line" size={13} />
          {channel.config.accessPolicy === 'pairing'
            ? (channel.config.allowedSenders.length > 0
                ? t('DM: paired ({count})', { count: channel.config.allowedSenders.length })
                : t('DM: send pairing code to bind'))
            : channel.config.accessPolicy === 'allowlist'
              ? t('DM: allowlist only')
              : t('DM: open to any user')}
        </span>
        <span>
          <RemixIcon name="group-line" size={13} />
          {channel.config.groupRequireMention
            ? t('Group: mention @Bot to respond')
            : t('Group: responds in bound workspace')}
        </span>
      </div>

      {(savedTestError || channel.lastError) && (
        <ChannelErrorAlert
          platform={channel.platform}
          rawMessage={savedTestError?.message ?? channel.lastError}
          code={savedTestError?.code}
          httpStatus={savedTestError?.httpStatus}
          compact
          onOpenGuide={() => onOpenEdit(channel)}
        />
      )}

      <div className="om-channel-saved-actions">
        {discordInviteUrl && (
          <a
            href={discordInviteUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="om-channels-tonal-btn om-channel-link-btn"
          >
            <RemixIcon name="external-link-line" size={13} />
            <span>{t('Invite to server')}</span>
          </a>
        )}
        <Button
          variant="plain"
          type="button"
          className="om-channels-tonal-btn"
          disabled={busy}
          onClick={() => void onTestSaved(channel)}
        >
          <RemixIcon name="plug-line" size={13} />
          <span>{t('Test connection')}</span>
        </Button>
        <Button
          variant="plain"
          type="button"
          className="om-channels-tonal-btn"
          disabled={busy}
          onClick={() => void onTogglePairings(channel.id)}
        >
          <RemixIcon name="user-add-line" size={13} />
          <span>{t('Pairings')}</span>
        </Button>
        <Button
          variant="plain"
          type="button"
          className="om-channels-tonal-btn"
          disabled={busy}
          onClick={() => onOpenEdit(channel)}
        >
          <RemixIcon name="edit-line" size={13} />
          <span>{t('Edit')}</span>
        </Button>

        {confirmingDelete ? (
          <div className="om-channel-revoke-confirm" role="group" aria-label={t('Confirm revoke')}>
            <span className="om-channel-revoke-label">{t('Revoke bot credentials?')}</span>
            <Button
              variant="plain"
              type="button"
              className="om-channels-danger-btn"
              disabled={busy}
              onClick={() => void onConfirmDelete(channel)}
            >
              {t('Confirm revoke')}
            </Button>
            <Button
              variant="plain"
              type="button"
              className="om-channels-tonal-btn"
              disabled={busy}
              onClick={onCancelDelete}
            >
              {t('Cancel')}
            </Button>
          </div>
        ) : (
          <Button
            variant="plain"
            type="button"
            className="om-channels-tonal-btn"
            data-tone="danger"
            disabled={busy}
            onClick={() => onRequestDelete(channel.id)}
          >
            <RemixIcon name="delete-bin-line" size={13} />
            <span>{t('Revoke channel')}</span>
          </Button>
        )}
      </div>

      {pairingsOpen && (
        <div className="om-channel-pairings-drawer" aria-label={t('Pairing requests')}>
          <div className="om-channel-pairings-head">
            <div>
              <strong>{t('DM pairing requests & collaborator invites')}</strong>
              <p>
                {t('Share a code for teammates to paste in DM, or approve incoming requests below.')}
              </p>
            </div>
            <Button
              variant="plain"
              type="button"
              className="om-channels-tonal-btn"
              disabled={creatingInvite}
              onClick={() => void onCreateInvite(channel.id)}
            >
              <RemixIcon name="link" size={13} />
              <span>{t('Create invite code')}</span>
            </Button>
          </div>

          {lastInviteCode && (
            <div className="om-channel-invite-banner" role="status">
              <span>{t('Send in DM')}: <code>{lastInviteCode}</code></span>
              <Button
                variant="plain"
                type="button"
                className="om-channels-tonal-btn"
                onClick={() => void onCopyText(lastInviteCode, t('Pairing code copied'))}
              >
                <RemixIcon name="file-copy-line" size={13} />
                <span>{t('Copy pairing code')}</span>
              </Button>
            </div>
          )}

          {pairingsLoading ? (
            <p className="om-muted">{t('Loading pairing requests…')}</p>
          ) : pairingsError ? (
            <div className="om-channel-feedback" role="alert" data-tone="error">
              <p>{pairingsError}</p>
            </div>
          ) : pairings.length === 0 ? (
            <p className="om-muted">{t('No pairing requests yet.')}</p>
          ) : (
            <div className="om-channel-pairings-list">
              {pairings.map((pairing) => {
                const deciding = decidingPairingId === pairing.id;
                const canDecide = pairing.status === 'pending' && Boolean(pairing.externalSenderId);
                const canCopyCode = pairing.status === 'pending' && !pairing.externalSenderId;
                return (
                  <div key={pairing.id} className="om-channel-pairing-row" data-status={pairing.status}>
                    <div className="om-channel-pairing-copy">
                      <div className="om-channel-pairing-head">
                        <code>{pairing.code}</code>
                        <span>
                          {pairing.externalSenderName
                            || pairing.externalSenderId
                            || (PAIRING_ROLE_LABELS[pairing.role] ? t(PAIRING_ROLE_LABELS[pairing.role]!) : pairing.role)}
                        </span>
                        <span className="om-channel-pairing-status" data-status={pairing.status}>
                          {t(pairing.status)}
                        </span>
                      </div>
                    </div>
                    {canDecide && (
                      <div className="om-channel-pairing-actions">
                        <Button
                          variant="plain"
                          type="button"
                          className="om-channels-primary-btn"
                          disabled={deciding}
                          onClick={() => void onDecidePairing(channel.id, pairing.id, true)}
                        >
                          {t('Approve', undefined, 'channel pairing')}
                        </Button>
                        <Button
                          variant="plain"
                          type="button"
                          className="om-channels-tonal-btn"
                          data-tone="danger"
                          disabled={deciding}
                          onClick={() => void onDecidePairing(channel.id, pairing.id, false)}
                        >
                          {t('Reject')}
                        </Button>
                      </div>
                    )}
                    {canCopyCode && (
                      <div className="om-channel-pairing-actions">
                        <Button
                          variant="plain"
                          type="button"
                          className="om-channels-tonal-btn"
                          onClick={() => void onCopyText(pairing.code, t('Pairing code copied'))}
                        >
                          <RemixIcon name="file-copy-line" size={13} />
                          <span>{t('Copy pairing code')}</span>
                        </Button>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
    </article>
  );
}
