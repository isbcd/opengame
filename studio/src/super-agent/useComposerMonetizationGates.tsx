import { useCallback, useEffect, useRef, useState } from 'react';
import { planMediaEntitlement } from '../../../shared/account-plan';
import { isModelRunnableOnProvider, type GatewayStatus, type Modality, type Model } from '../../../shared/gateway';
import { isResolutionLockedForComposer } from '../../../shared/image-resolution-cap';
import { isUnifiedCloudGateway } from '../../../shared/monetization-gate';
import { sanitizeSnakeEnum } from '../../../tracking/v2/contract.ts';
import { useAccountSummary } from '../motion/AccountSettings';
import { newCampaignEntryId } from '../motion/campaignAttribution';
import { openEntitlementModal } from '../motion/entitlementModalBus';
import { isOpenDesignProvider, openDesignImageModelTier } from '../motion/imageMenuModels';
import { ModelPickerTierTag } from '../motion/ModelPickerMenu';
import { openBalanceGate, openResolutionGate, requiredPlanForResolution } from '../motion/monetization/monetizationGateBus';
import {
  isTrackingV2Protocol,
  trackV2ElementClicked,
  trackV2ElementViewedWithEntryId,
} from '../motion/trackingV2';
import { normalizePlanTier } from '../motion/yearEndFlagships';
import { useV2RouteContext } from '../router/V2RouteContext';
import { useIsKnownCloudGuest } from '../utils/cloudRuntime';
import { resolvePickerStudioId } from './chatStudioId';
import type { SuperAgentCreationModeId } from './ModeResourceShowcase';

type ComposerModelTierState =
  | { kind: 'free'; label: string; locked: false }
  | { kind: 'plus' | 'pro'; label: string; locked: true }
  | { kind: 'none'; locked: false };

export function useComposerMonetizationGates({
  modeId,
  providers,
  models,
  openMenu,
  setOpenMenu,
}: {
  modeId: SuperAgentCreationModeId;
  providers: GatewayStatus['providers'];
  models?: Model[];
  openMenu: string | null;
  setOpenMenu: (next: null) => void;
}) {
  const { account } = useAccountSummary({ eager: false });
  const cloudGuest = useIsKnownCloudGuest();
  const pickerStudioId = resolvePickerStudioId(modeId);
  const routeCtx = useV2RouteContext({ page: 'studio', studio: pickerStudioId === 'tv' ? 'super_agent' : pickerStudioId });
  const [pickerTierEntryId, setPickerTierEntryId] = useState<string>(newCampaignEntryId);
  const pickerTierEntryIdRef = useRef(pickerTierEntryId);
  pickerTierEntryIdRef.current = pickerTierEntryId;
  const [resGateEntryId, setResGateEntryId] = useState<string>(newCampaignEntryId);
  const resGateEntryIdRef = useRef(resGateEntryId);
  resGateEntryIdRef.current = resGateEntryId;

  const accountProviderPlan = providers.find(provider => isOpenDesignProvider(provider.id) && provider.plan)?.plan;
  const resolvedPlan = account?.plan ?? accountProviderPlan;
  const normalizedTier = normalizePlanTier(resolvedPlan);
  const signedInAccount = !cloudGuest && Boolean(
    account?.state === 'signed-in'
    || providers.some(provider => provider.id === 'account' && provider.available)
    || (isUnifiedCloudGateway(providers) && providers.some(provider => provider.available && Boolean(provider.plan))),
  );
  const planAuthorityResolved = Boolean(
    account?.state === 'signed-in'
    && !account.billingUnavailable
    && resolvedPlan?.trim(),
  );
  const isFreePlanUser = signedInAccount
    && planAuthorityResolved
    && (normalizedTier === 'free' || normalizedTier === 'go' || planMediaEntitlement(resolvedPlan) === 'not-included');
  const isPlusPlanUser = signedInAccount && planAuthorityResolved && normalizedTier === 'plus';
  const isProOrAbove = signedInAccount && planAuthorityResolved && (normalizedTier === 'pro' || normalizedTier === 'max' || normalizedTier === 'ultra');
  const rawBalance = account?.balance != null ? Number(account.balance) : null;
  const freeTrialActive = isFreePlanUser && (rawBalance == null || !Number.isFinite(rawBalance) || rawBalance > 0);
  const unifiedCloud = isUnifiedCloudGateway(providers);
  const prevModelMenuOpenRef = useRef(false);
  const isModelMenuOpen = openMenu === 'image-model' || openMenu === 'video-model' || openMenu === 'audio-model';

  const isModelFreeEntitled = useCallback((model: Model): boolean => {
    if (!isModelRunnableOnProvider(model, providers)) return false;
    const provider = providers.find(item => item.id === model.provider);
    if (!provider) return false;
    if (provider.mediaEntitlement === 'included') return true;
    return Boolean(provider.entitledModelIds?.includes(model.id));
  }, [providers]);

  const resolveModelTierState = useCallback((model?: Model): ComposerModelTierState => {
    if (!model) return { kind: 'none', locked: false };
    const accountBilled = model.provider === 'account' || (model.provider === 'opendesign' && unifiedCloud);
    const imageTier = accountBilled ? openDesignImageModelTier(model) : null;
    if (cloudGuest && accountBilled) {
      if (imageTier === 'free') return { kind: 'free', label: 'Free', locked: false };
      if (imageTier === 'pro') return { kind: 'pro', label: 'Pro / Max', locked: true };
      return { kind: 'plus', label: 'Plus', locked: true };
    }
    if (signedInAccount && imageTier) {
      if (isProOrAbove) return { kind: 'none', locked: false };
      if (isPlusPlanUser) {
        return imageTier === 'pro' ? { kind: 'pro', label: 'Pro / Max', locked: true } : { kind: 'none', locked: false };
      }
      if (isFreePlanUser) {
        const freeEntitled = isModelFreeEntitled(model);
        if (imageTier === 'free' && freeTrialActive && freeEntitled) return { kind: 'free', label: 'Free', locked: false };
        if (freeEntitled) return { kind: 'none', locked: false };
        return imageTier === 'pro'
          ? { kind: 'pro', label: 'Pro / Max', locked: true }
          : { kind: 'plus', label: 'Plus', locked: true };
      }
    }
    if (signedInAccount && isFreePlanUser && accountBilled && !isModelFreeEntitled(model)) {
      return { kind: 'plus', label: 'Plus', locked: true };
    }
    return { kind: 'none', locked: false };
  }, [cloudGuest, freeTrialActive, isFreePlanUser, isModelFreeEntitled, isPlusPlanUser, isProOrAbove, signedInAccount, unifiedCloud]);

  const activeModelMenuModality: Modality | null =
    openMenu === 'image-model' ? 'image'
      : openMenu === 'video-model' ? 'video'
        : openMenu === 'audio-model' ? 'audio'
          : null;
  const openMenuHasLockedModels = Boolean(
    activeModelMenuModality
      && (models
        ? models.some(item => item.modality === activeModelMenuModality && resolveModelTierState(item).locked)
        : (cloudGuest || (signedInAccount && !isProOrAbove && (isFreePlanUser || isPlusPlanUser)))),
  );

  useEffect(() => {
    if (isModelMenuOpen) {
      prevModelMenuOpenRef.current = true;
      if (openMenuHasLockedModels && !routeCtx.suppressed) {
        const result = trackV2ElementViewedWithEntryId(
          {
            page: routeCtx.page,
            ...(routeCtx.scene ? { scene: routeCtx.scene } : {}),
            area: 'composer',
            element: 'upgrade',
            hook_id: 'model_switcher_gate',
            entry_id: pickerTierEntryIdRef.current,
          },
          { studio: pickerStudioId, viewKey: `composer_model_picker:${pickerStudioId}:${openMenu}` },
        );
        if (result.status === 'duplicate' && result.entryId && result.entryId !== pickerTierEntryIdRef.current) {
          pickerTierEntryIdRef.current = result.entryId;
          setPickerTierEntryId(result.entryId);
        }
      }
      return;
    }
    if (!prevModelMenuOpenRef.current) return;
    prevModelMenuOpenRef.current = false;
    if (!isTrackingV2Protocol()) {
      setPickerTierEntryId(newCampaignEntryId());
    }
  }, [isModelMenuOpen, openMenu, openMenuHasLockedModels, pickerStudioId, routeCtx.page, routeCtx.scene, routeCtx.suppressed]);

  const notifyLockedResolutionViewed = useCallback(() => {
    if (routeCtx.suppressed) return;
    const result = trackV2ElementViewedWithEntryId(
      {
        page: routeCtx.page,
        ...(routeCtx.scene ? { scene: routeCtx.scene } : {}),
        area: 'composer',
        element: 'upgrade',
        hook_id: 'plan_tier_gate',
        entry_id: resGateEntryIdRef.current,
      },
      { studio: pickerStudioId, viewKey: `composer_res_gate:${pickerStudioId}` },
    );
    if (result.status === 'duplicate' && result.entryId && result.entryId !== resGateEntryIdRef.current) {
      resGateEntryIdRef.current = result.entryId;
      setResGateEntryId(result.entryId);
    }
  }, [pickerStudioId, routeCtx.page, routeCtx.scene, routeCtx.suppressed]);

  const renderModelTierBadge = (tier: ComposerModelTierState) => {
    if (tier.kind === 'free') {
      return <ModelPickerTierTag tone="free" label={tier.label} className="om-picker-free-badge" testId="sa-model-picker-free-badge" />;
    }
    if (tier.kind === 'plus' || tier.kind === 'pro') {
      return (
        <ModelPickerTierTag
          tone="locked"
          tier={tier.kind}
          label={tier.label}
          className="om-picker-lock-badge"
          testId={`sa-model-picker-lock-${tier.kind}`}
        />
      );
    }
    return undefined;
  };

  const modelTierFor = (model: Model) => {
    const state = resolveModelTierState(model);
    return { locked: state.locked, badge: renderModelTierBadge(state) };
  };

  const interceptModelSelect = (
    modality: Modality,
    list: Model[],
    onSelect: (id: string, nextModel?: Model) => void,
  ) => (id: string, nextModel?: Model) => {
    const targetModel = id === 'auto' ? undefined : (nextModel ?? list.find(item => item.id === id));
    const tier = resolveModelTierState(targetModel);
    if (targetModel && tier.locked) {
      const pickerModality = modality === 'image' || modality === 'video' || modality === 'audio' ? modality : 'all';
      const entryId = pickerTierEntryIdRef.current;
      trackV2ElementClicked(
        {
          page: routeCtx.page,
          ...(routeCtx.scene ? { scene: routeCtx.scene } : {}),
          area: 'composer',
          element: cloudGuest ? 'sign_in' : 'upgrade',
          hook_id: 'model_switcher_gate',
          entry_id: entryId,
        },
        { studio: pickerStudioId },
      );
      setOpenMenu(null);
      if (!isTrackingV2Protocol()) {
        window.setTimeout(() => setPickerTierEntryId(newCampaignEntryId()), 0);
      }
      if (cloudGuest) {
        openEntitlementModal({
          mode: 'guest',
          hookId: 'model_picker_upgrade',
          entryId,
          signInClickTracked: true,
          attribution: {
            studioId: pickerStudioId,
            modelId: targetModel.modelId,
            modelProvider: targetModel.provider,
            modality: pickerModality === 'all' ? undefined : pickerModality,
            gateReason: 'guest_signin',
          },
        });
        return;
      }
      openBalanceGate({
        reason: 'plan_not_included',
        pageName: 'creative_studio',
        studioId: pickerStudioId,
        modality: pickerModality,
        entryId,
        hookId: 'model_picker_upgrade',
        requiredPlan: tier.kind === 'pro' ? 'pro' : 'plus',
        recommendedPlan: tier.kind === 'pro' ? 'pro' : 'plus',
      });
      return;
    }
    onSelect(id, nextModel);
  };

  const isLockedHighResForModel = (model?: Model) => (value: string): boolean => {
    if (!model || !isOpenDesignProvider(model.provider)) return false;
    if (!cloudGuest && !planAuthorityResolved) return false;
    const rawPlan = resolvedPlan?.trim().toLowerCase();
    const isTeamOrEnterprise = rawPlan === 'team' || rawPlan === 'enterprise';
    const highResLockedForPlan = cloudGuest
      || (signedInAccount && !isProOrAbove && !isTeamOrEnterprise && (isFreePlanUser || isPlusPlanUser));
    return isResolutionLockedForComposer(
      value,
      model.modality,
      account,
      model.modelId ?? model.id,
      rawPlan,
      isFreePlanUser,
      highResLockedForPlan,
    );
  };

  const handleLockedResolutionClick = (modality: Modality) => (value: string, labelText: string, entryId?: string) => {
    const resolvedEntryId = entryId ?? resGateEntryIdRef.current;
    const optionValue = sanitizeSnakeEnum(labelText || value);
    trackV2ElementClicked(
      {
        page: routeCtx.page,
        ...(routeCtx.scene ? { scene: routeCtx.scene } : {}),
        area: 'composer',
        element: cloudGuest ? 'sign_in' : 'upgrade',
        ...(optionValue ? { option_value: optionValue } : {}),
        hook_id: 'plan_tier_gate',
        entry_id: resolvedEntryId,
      },
      { studio: pickerStudioId },
    );
    if (cloudGuest) {
      openEntitlementModal({
        mode: 'guest',
        hookId: 'studio_res_gate',
        entryId: resolvedEntryId,
        signInClickTracked: true,
        attribution: {
          studioId: pickerStudioId,
          modality: modality === 'image' || modality === 'video' || modality === 'audio' ? modality : 'image',
          gateReason: 'resolution_locked',
        },
      });
      return;
    }
    openResolutionGate({
      resolutionLabel: labelText,
      requiredPlan: requiredPlanForResolution([value, labelText].filter(Boolean).join(' / ')),
      pageName: 'creative_studio',
      studioId: pickerStudioId,
      modality: modality === 'image' || modality === 'video' || modality === 'audio' ? modality : 'all',
      entryId: resolvedEntryId,
    });
  };

  const resolutionGateProps = (modality: Modality, model?: Model) => ({
    isLockedResolution: isLockedHighResForModel(model),
    onLockedResolutionClick: handleLockedResolutionClick(modality),
    onLockedResolutionViewed: notifyLockedResolutionViewed,
  });

  return {
    modelTierFor,
    interceptModelSelect,
    isLockedHighResForModel,
    handleLockedResolutionClick,
    notifyLockedResolutionViewed,
    resolutionGateProps,
  };
}
