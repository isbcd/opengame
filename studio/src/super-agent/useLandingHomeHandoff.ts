import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import type { SuperAgentHandoffPayload } from '../../../shared/capability-hub';
import type { LocalAgent } from '../../../shared/local-agents';
import type { SuperAgentResourceAttachment } from '../../../shared/super-agent';
import { currentGameUrl, replaceGameUrl } from '../gameHostBoundary/chrome';
import { readHostedAccountSummary } from '../motion/AccountSettings';
import { holdSuperAgentHandoff } from '../motion/superAgentHandoff';
import { getCachedCloudDisklessMode } from '../utils/cloudRuntime';
import type { AgentSelection } from './ConversationStream';
import type { SuperAgentCreationModeId } from './ModeResourceShowcase';
import {
  buildLandingHomeHandoffPayload,
  claimLandingHomeHandoff,
  clearLandingHomeHandoffPointer,
  deleteLandingHomeHandoff,
  evaluateHandoffAccountMatch,
  getOrCreateLandingTabId,
  isGuestHandoffAuthorizedInCurrentTab,
  peekLandingHomeHandoffId,
  readLandingHomeHandoff,
  sameHostedAccountIdentity,
  type HostedAccountIdentity,
} from './landingHomeHandoff';
import { readSuperAgentPromptLink, withoutSuperAgentPromptLink } from './superAgentPromptLink';
import { uploadSuperAgentFile } from './superAgentClient';

// Object spread keeps this guard through queueing. JSON serialization never carries it.
const submissionCheck = Symbol('landing owner check');
type GuardedPayload = SuperAgentHandoffPayload & { [submissionCheck]?: () => Promise<boolean> };
export function landingSubmissionGuard(payload: GuardedPayload) {
  return payload[submissionCheck];
}

interface LandingHomeHandoffOptions {
  active: boolean;
  agents: readonly LocalAgent[];
  agentsLoaded: boolean;
  chatId: string | null;
  cloudGuest: boolean;
  cloudAccountEpoch: number;
  selection: AgentSelection;
  routedChatIdRef: { current: string | null };
  setSelection: Dispatch<SetStateAction<AgentSelection>>;
  markModelPicked: () => void;
  onChatIdChange: (id: string | null, replace?: boolean, mode?: SuperAgentCreationModeId | null) => void;
  applyPendingHandoff: () => void;
}

interface PendingModelDispatch {
  handoffId: string;
  targetModel?: string;
  owner: HostedAccountIdentity | null;
  payload: GuardedPayload;
  urlHref: string;
}

async function uploadHandoffFiles(
  files: File[],
): Promise<{ attachments: SuperAgentResourceAttachment[]; failedCount: number }> {
  if (files.length === 0) return { attachments: [], failedCount: 0 };
  const results = await Promise.allSettled(files.map(file => uploadSuperAgentFile(file)));
  const attachments: SuperAgentResourceAttachment[] = [];
  let failedCount = 0;
  for (const result of results) {
    if (result.status === 'fulfilled' && result.value) attachments.push(result.value);
    else failedCount += 1;
  }
  return { attachments, failedCount };
}

async function readHostedAccountIdentity(): Promise<HostedAccountIdentity | null> {
  try {
    // A cached summary can outlive a session or workspace change in another tab.
    const account = await readHostedAccountSummary(false, false);
    if (account.state !== 'signed-in') return null;
    const appUserId = account.appUserId?.trim();
    const workspaceId = account.activeWorkspace?.id?.trim();
    return appUserId && workspaceId ? { appUserId, workspaceId } : null;
  } catch {
    console.warn('[useLandingHomeHandoff] Waiting for a verified account.');
    return null;
  }
}

function modelMatchesLandingChoice(id: string, label: string, wanted: string): boolean {
  const normalizedId = id.trim().toLowerCase();
  const normalizedLabel = label.trim().toLowerCase();
  if (normalizedId === wanted || normalizedLabel === wanted) return true;
  const separator = normalizedId.indexOf('/') >= 0 ? '/' : ':';
  const providerSeparator = normalizedId.indexOf(separator);
  return providerSeparator > 0 && normalizedId.slice(providerSeparator + 1) === wanted;
}

export function useLandingHomeHandoff({
  active,
  agents,
  agentsLoaded,
  chatId,
  cloudGuest,
  cloudAccountEpoch,
  selection,
  routedChatIdRef,
  setSelection,
  markModelPicked,
  onChatIdChange,
  applyPendingHandoff,
}: LandingHomeHandoffOptions): void {
  const consumingLandingHandoffRef = useRef<string | null>(null);
  const pendingModelDispatchRef = useRef<PendingModelDispatch | null>(null);
  const retryQueuedRef = useRef(false);
  const [retryTick, setRetryTick] = useState(0);
  const retry = useRef<{ id: string; timer?: number } | null>(null);
  const claimedRef = useRef<{
    id: string;
    owner: HostedAccountIdentity | null;
    uploads?: Awaited<ReturnType<typeof uploadHandoffFiles>>;
  } | null>(null);
  const mounted = useRef(false);
  const completed = useRef<string | null>(null);
  const waitingForQueue = useRef<string | null>(null);
  const lastAttemptEpoch = useRef(cloudAccountEpoch);
  const lastLoaded = useRef(agentsLoaded);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      window.clearTimeout(retry.current?.timer);
    };
  }, []);

  const unlock = useCallback((id: string, unavailable: boolean) => {
    if (consumingLandingHandoffRef.current !== id) return;
    consumingLandingHandoffRef.current = null;
    if (!unavailable || !mounted.current) return;
    if (retryQueuedRef.current) {
      retryQueuedRef.current = false;
      setRetryTick(tick => tick + 1);
    } else if (retry.current?.id !== id) {
      retry.current = { id, timer: window.setTimeout(() => setRetryTick(tick => tick + 1), 1000) };
    }
  }, []);

  // Always read the latest readiness state inside async steps so mid-flight updates
  // to `agentsLoaded` or account identity are never dropped by stale closures.
  const latestRef = useRef({ agents, agentsLoaded, selection, cloudAccountEpoch });
  latestRef.current = { agents, agentsLoaded, selection, cloudAccountEpoch };

  const dispatch = useCallback(async (queued: PendingModelDispatch) => {
    const { handoffId, owner, payload, urlHref } = queued;
    const epoch = latestRef.current.cloudAccountEpoch;
    const current = owner && queued.targetModel ? await readHostedAccountIdentity() : owner;
    if (!mounted.current || currentGameUrl().href !== urlHref) return true;
    if ((owner && !current) || epoch !== latestRef.current.cloudAccountEpoch) return false;
    const retire = () => {
      completed.current = handoffId;
      replaceGameUrl(withoutSuperAgentPromptLink(urlHref));
      void deleteLandingHomeHandoff(handoffId);
    };
    if (!sameHostedAccountIdentity(owner, current)) {
      retire();
      return true;
    }
    if (owner && payload.autoSend) {
      waitingForQueue.current = handoffId;
      payload[submissionCheck] = async () => {
        if (waitingForQueue.current !== handoffId) return false;
        const sendEpoch = latestRef.current.cloudAccountEpoch;
        const latest = await readHostedAccountIdentity();
        if (!mounted.current || waitingForQueue.current !== handoffId || currentGameUrl().href !== urlHref) return false;
        waitingForQueue.current = null;
        if (!latest || sendEpoch !== latestRef.current.cloudAccountEpoch) {
          consumingLandingHandoffRef.current = handoffId;
          unlock(handoffId, true);
          return false;
        }
        retire();
        return sameHostedAccountIdentity(latest, owner);
      };
    } else retire();
    holdSuperAgentHandoff(payload);
    if (routedChatIdRef.current) onChatIdChange(null, true, payload.mode ?? null);
    else applyPendingHandoff();
    return true;
  }, [applyPendingHandoff, onChatIdChange, routedChatIdRef, unlock]);

  useEffect(() => {
    const queued = pendingModelDispatchRef.current;
    if (!active || !queued || selection.model !== queued.targetModel) return;
    pendingModelDispatchRef.current = null;
    retryQueuedRef.current = false;
    void dispatch(queued).then(done => unlock(queued.handoffId, !done));
  }, [active, dispatch, selection.model, unlock]);

  useEffect(() => {
    if (!active || typeof window === 'undefined') return;
    if (pendingModelDispatchRef.current) return;
    const url = currentGameUrl();
    const explicitId = url.searchParams.get('home_handoff');
    const link = readSuperAgentPromptLink(url.search);
    const hasLink = Boolean(link || url.searchParams.get('remix')?.trim());
    const homeHandoffId = hasLink || explicitId !== null ? explicitId : peekLandingHomeHandoffId(url.search);
    if (homeHandoffId) {
      if (cloudGuest || completed.current === homeHandoffId) return;
      if (waitingForQueue.current === homeHandoffId) {
        if (lastAttemptEpoch.current !== cloudAccountEpoch) retryQueuedRef.current = true;
        return;
      }
      if (consumingLandingHandoffRef.current === homeHandoffId) {
        // Readiness dependencies (agentsLoaded / cloudAccountEpoch) changed while a check
        // was already in flight: schedule a re-run if the in-flight pass exits early.
        if (lastAttemptEpoch.current !== cloudAccountEpoch || lastLoaded.current !== agentsLoaded) retryQueuedRef.current = true;
        return;
      }
      lastAttemptEpoch.current = cloudAccountEpoch;
      lastLoaded.current = agentsLoaded;
      consumingLandingHandoffRef.current = homeHandoffId;
      retryQueuedRef.current = false;
      const fallbackLink = link;
      const tabId = getOrCreateLandingTabId();
      let unavailable = false;
      const attemptAccountEpoch = latestRef.current.cloudAccountEpoch;
      const tracksCloudAccountEpoch = getCachedCloudDisklessMode();
      const accountEpochChanged = () => (
        tracksCloudAccountEpoch && latestRef.current.cloudAccountEpoch !== attemptAccountEpoch
      );
      void (async () => {
        const rejectStaleUpload = async () => {
          await deleteLandingHomeHandoff(homeHandoffId);
          replaceGameUrl(withoutSuperAgentPromptLink(url.href));
          completed.current = homeHandoffId;
        };
        try {
          // 1. Peek without claiming so we can verify account ownership (by appUserId)
          // and wait for model catalog before acquiring the cross-tab processing lock.
          const peeked = await readLandingHomeHandoff(homeHandoffId);
          if (peeked === 'unavailable') { unavailable = true; return; }
          if (!peeked) {
            await deleteLandingHomeHandoff(homeHandoffId);
            replaceGameUrl(withoutSuperAgentPromptLink(url.href));
            completed.current = homeHandoffId;
            if (fallbackLink) {
              holdSuperAgentHandoff(fallbackLink);
              if (routedChatIdRef.current) onChatIdChange(null, true, fallbackLink.mode ?? null);
              else applyPendingHandoff();
            }
            return;
          }

          // 1b. Guest handoffs belong strictly to the originating tab: if opened in
          // another tab, do nothing and leave the draft untouched for the original tab.
          if (peeked.ownerKind === 'guest' && !isGuestHandoffAuthorizedInCurrentTab(peeked.id)) {
            return;
          }

          // Do not resolve the owner until the model catalog is ready to claim.
          if (peeked.model && !latestRef.current.agentsLoaded) return;
          const verifyOwner = tracksCloudAccountEpoch && peeked.ownerKind !== 'unknown';
          const owner = verifyOwner ? await readHostedAccountIdentity() : null;
          if (!mounted.current || currentGameUrl().href !== url.href) return;
          if (verifyOwner && !owner) { unavailable = true; return; }
          const prior = claimedRef.current?.id === homeHandoffId ? claimedRef.current : null;
          if ((prior && !sameHostedAccountIdentity(prior.owner, owner)) ||
              (owner && evaluateHandoffAccountMatch(peeked, owner.appUserId) === 'mismatch')) {
            await rejectStaleUpload();
            return;
          }

          // The catalog may have reset while the identity request was pending.
          if (peeked.model && !latestRef.current.agentsLoaded) return;
          if (accountEpochChanged()) {
            retryQueuedRef.current = true;
            unavailable = true;
            return;
          }

          // 3. Atomically claim in a single readwrite IndexedDB transaction (only 1 tab ever auto-sends).
          const claimed = await claimLandingHomeHandoff(homeHandoffId, tabId, owner);
          if (claimed.status === 'unavailable') { unavailable = true; return; }
          if (claimed.status === 'mismatch') {
            await rejectStaleUpload();
            return;
          }
          if (claimed.status === 'missing') {
            await deleteLandingHomeHandoff(homeHandoffId);
            replaceGameUrl(withoutSuperAgentPromptLink(url.href));
            completed.current = homeHandoffId;
            if (fallbackLink) {
              holdSuperAgentHandoff(fallbackLink);
              if (routedChatIdRef.current) onChatIdChange(null, true, fallbackLink.mode ?? null);
              else applyPendingHandoff();
            }
            return;
          }
          if (claimed.status === 'claimed-by-other') {
            replaceGameUrl(withoutSuperAgentPromptLink(url.href));
            completed.current = homeHandoffId;
            return;
          }
          const { record } = claimed;
          const attempt: NonNullable<typeof claimedRef.current> = prior ?? { id: homeHandoffId, owner };
          claimedRef.current = attempt;
          if (!mounted.current || currentGameUrl().href !== url.href) return;
          if (accountEpochChanged()) { unavailable = true; return; }
          let canAutoSend = claimed.canAutoSend && !prior && record.rolloutAutoSend === true &&
            Boolean(owner) && explicitId === record.id && record.ownerKind !== 'unknown';

          let matchedModelId: string | null = null;
          const liveSelection = latestRef.current.selection;
          if (record.model) {
            const wanted = record.model.trim().toLowerCase();
            const availableAgents = latestRef.current.agents;
            const preferredAgent = availableAgents.find(item => item.id === liveSelection.engine);
            const matchModel = (agent: LocalAgent | undefined) => agent?.models?.find(
              model => modelMatchesLandingChoice(model.id, model.label, wanted),
            );
            const matched = matchModel(preferredAgent)
              ?? availableAgents.map(matchModel).find(Boolean);
            if (matched) {
              matchedModelId = matched.id;
            } else {
              canAutoSend = false;
            }
          }

          // 4. Upload attachments; if any file fails, stop and prefill for manual send.
          const { attachments: uploadedAttachments, failedCount } = attempt.uploads ??= await uploadHandoffFiles(record.files);
          if (failedCount > 0) {
            canAutoSend = false;
          }
          if (!mounted.current || currentGameUrl().href !== url.href) return;

          // Keep the handoff bound to the signed-in account and workspace that accepted its files.
          // A confirmed identity change aborts the transfer; an inconclusive read keeps the
          // draft available so a later readiness retry can verify it before dispatching.
          if (owner) {
            const accountAfterUpload = await readHostedAccountIdentity();
            if (!accountAfterUpload) { unavailable = true; return; }
            if (accountEpochChanged() || !sameHostedAccountIdentity(owner, accountAfterUpload)) {
              await rejectStaleUpload();
              return;
            }
          }

          const payload = buildLandingHomeHandoffPayload(record, uploadedAttachments, { autoSend: canAutoSend });

          // 5. If switching models, keep consumingLandingHandoffRef locked until the
          // deferred dispatch deletes the draft and cleans the URL.
          if (matchedModelId && latestRef.current.selection.model !== matchedModelId) {
            pendingModelDispatchRef.current = {
              handoffId: homeHandoffId,
              targetModel: matchedModelId,
              owner,
              payload,
              urlHref: url.href,
            };
            markModelPicked();
            setSelection(prev => (prev.model === matchedModelId ? prev : { ...prev, model: matchedModelId }));
            return;
          }

          unavailable = !await dispatch({ handoffId: homeHandoffId, owner, payload, urlHref: url.href });
        } finally {
          if (!pendingModelDispatchRef.current) unlock(homeHandoffId, unavailable);
        }
      })();
      return;
    }
    if (hasLink && !explicitId) clearLandingHomeHandoffPointer();
    if (!link) return;
    replaceGameUrl(withoutSuperAgentPromptLink(url.href));
    holdSuperAgentHandoff(link);
    if (chatId) onChatIdChange(null, true, link.mode ?? null);
    else applyPendingHandoff();
  }, [active, dispatch, unlock, agents, agentsLoaded, chatId, cloudAccountEpoch, cloudGuest, markModelPicked, onChatIdChange, applyPendingHandoff, retryTick, routedChatIdRef, selection.engine, selection.model, setSelection]);
}
