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
 * E19 · High-intent lightweight upgrade card inside the Skill detail drawer (below Run in Super Agent).
 * Shown to guests and signed-in Free/Go users; automatically hidden for Plus+ accounts.
 */
export function SkillMcpUpgradeCard({
  surface = 'skill_detail',
  skillId,
  compact = false,
  account: accountProp,
}: {
  surface?: 'skill_detail';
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
      testId="e19-skill-detail-upgrade-card"
      surface={surface}
      compact={compact}
      audience={audience}
      title={t('Upgrade to Plus for cloud Skill & MCP generation')}
      subtitle={t('Unlock cloud image, video, and audio flagship models with zero multi-platform API keys.')}
      ctaLabel={t(audience === 'guest' ? 'Sign in to upgrade' : 'Upgrade to Plus')}
      pageName="skills"
      v2Page="template_detail"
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
