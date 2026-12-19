import type { AccountSummary } from '../../../../shared/provider-directory';
import { useI18n } from '../../i18n/I18n';
import { useAccountSummary } from '../AccountSettings';
import { InlineUpgradeStrip, resolveUpsellAudience } from './InlineUpgradeStrip';

function cleanSkillSegment(skillId?: string | null): string {
  if (!skillId) return '';
  return skillId
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '_')
    .replace(/_{2,}/g, '_')
    .replace(/^_+|_+$/g, '');
}

/**
 * E19 · Lightweight upgrade card for Plugins, Skills list, and Skill detail surfaces.
 * Shown to guests and signed-in Free/Go users; automatically hidden for Plus+ accounts.
 */
export function SkillMcpUpgradeCard({
  surface,
  skillId,
  compact = false,
  account: accountProp,
}: {
  surface: 'plugins' | 'skills' | 'skill_detail';
  skillId?: string | null;
  compact?: boolean;
  account?: AccountSummary | null;
}) {
  const { t } = useI18n();
  const { account: liveAccount } = useAccountSummary({ eager: accountProp === undefined });
  const account = accountProp !== undefined ? accountProp : liveAccount;
  const audience = resolveUpsellAudience(account, { allowGuest: true });
  if (!audience) return null;

  const skillSlug = cleanSkillSegment(skillId);
  const placementId = skillSlug
    ? `cloud_web__skills__none__all__skl_upgrade_${skillSlug}`
    : 'cloud_web__skills__none__all__skl_upgrade';

  return (
    <InlineUpgradeStrip
      testId={surface === 'skill_detail' ? 'e19-skill-detail-upgrade-card' : `e19-${surface}-upgrade-card`}
      surface={surface}
      compact={compact}
      audience={audience}
      title={t('Upgrade to Plus for cloud Skill & MCP generation')}
      subtitle={t('Unlock cloud image, video, and audio flagship models with zero multi-platform API keys.')}
      ctaLabel={t(audience === 'guest' ? 'Sign in to upgrade' : 'Upgrade to Plus')}
      pageName="skills"
      v2Page={surface === 'skill_detail' ? 'template_detail' : 'explore'}
      v2Scene="skills"
      v2Area="skills_library"
      studioId="none"
      v2Studio="none"
      modality="all"
      v2HookId="plan_tier_gate"
      entitlementHookId="studio_free_gate"
      placementId={placementId}
      viewKey={skillSlug ? `e19_skill_upgrade:${surface}:${skillSlug}` : `e19_skill_upgrade:${surface}`}
    />
  );
}

/**
 * E19 · Lightweight upgrade strip on the MCP Connection page for signed-in Free/Go users
 * (signed-out guests already receive the top sign-in entitlement strip; Plus+ stays clean).
 */
export function McpFreeUpgradeStrip({
  account,
  inSettings = false,
}: {
  account: AccountSummary | null | undefined;
  inSettings?: boolean;
}) {
  const { t } = useI18n();
  const audience = resolveUpsellAudience(account, { allowGuest: false });
  if (audience !== 'free') return null;

  return (
    <InlineUpgradeStrip
      testId="e19-mcp-upgrade-strip"
      surface="mcp"
      compact={inSettings}
      audience="free"
      title={t('Upgrade to Plus for cloud Skill & MCP generation')}
      subtitle={t('Unlock cloud image, video, and audio flagship models with zero multi-platform API keys.')}
      ctaLabel={t('Upgrade to Plus')}
      pageName="mcp"
      v2Page="settings"
      v2Scene="mcp"
      v2Area="mcp_connect"
      studioId="none"
      v2Studio="none"
      modality="all"
      v2HookId="plan_tier_gate"
      entitlementHookId="mcp_oauth"
      placementId="cloud_web__mcp_connect__none__all__mcp_setup_upgrade"
      viewKey={inSettings ? 'e19_mcp_upgrade:settings' : 'e19_mcp_upgrade:page'}
    />
  );
}
