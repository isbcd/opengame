import { useCallback, useEffect, useRef } from 'react';
import type { SuperAgentHandoffPayload } from '../../../shared/capability-hub';
import { STUDIO_LOGOUT_REVISION } from '../../../shared/draft-carry';
import { currentGameUrl } from '../gameHostBoundary/chrome';
import { holdSuperAgentHandoff } from '../motion/superAgentHandoff';
import { getPrivateSwrIdentity, subscribePrivateStorageInvalidation } from '../motion/swrCache';
import { safeLocalStorage, safeSessionStorage } from '../utils/safeStorage';
import { normalizeGameSummaries } from '../motion/game/gameCatalogValidation';
import type { ModeComposerOptions } from './ModeComposerControls';
import { manualDraft, type ComposerExample } from './composerExample';
import { landingGame, landingRequest, silentLandingRestore, type LandingEntry } from './optimisticHandoff';
import { peekLandingHomeHandoffId, sameHostedAccountIdentity, type HostedAccountIdentity } from './landingHomeHandoff';

export function pageOwnerChanged(owner: HostedAccountIdentity) {
  const page = getPrivateSwrIdentity();
  return Boolean(page && owner.userId && owner.workspaceId && page !== `${owner.userId}:${owner.workspaceId}`);
}

export type LandingEditor = {
  requestId?: string;
  prompt: string;
  attachments: NonNullable<SuperAgentHandoffPayload['attachments']>;
  busy: boolean;
  occupied: boolean;
  hasLandingInput?: () => boolean;
};
type StoredDraft = {
  owner: HostedAccountIdentity;
  payload: SuperAgentHandoffPayload;
  revision: string | null;
  uploadedSlots?: number[];
  pendingUploads?: boolean;
  submitted?: { id: string; prompt: string; files: string; gameKey?: string; example?: ComposerExample };
};
function originalPrompt(text: string, submitted?: StoredDraft['submitted']) {
  if (!submitted?.example || submitted.prompt !== text) return text;
  return manualDraft({ text, mentions: [], segments: [{ type: 'text', text }] }, submitted.example).text;
}

function restoreGame(entry: LandingEntry, submitted?: StoredDraft['submitted']) {
  if (!submitted?.gameKey || entry.prompt !== originalPrompt(submitted.prompt, submitted)) return;
  try {
    // The first-send key captures the selected card, including its publication and cover.
    const [, options]: [string, ModeComposerOptions] = JSON.parse(submitted.gameKey);
    const template = options.gameTemplate;
    if (template?.source !== 'template' || template.external || template.multiplayer ||
      !normalizeGameSummaries([template]).length || options.explicitOptionKeys?.some(key => typeof key !== 'string')) return;
    entry[landingGame] = {
      text: submitted.prompt, example: submitted.example,
      options: {
        gameTemplate: template,
        gameGenre: options.gameGenre, gameOrientation: options.gameOrientation,
        gameStyle: options.gameStyle, gameSetting: options.gameSetting, gamePlayableAd: options.gamePlayableAd,
        explicitOptionKeys: options.explicitOptionKeys,
      },
    };
  } catch {
    // Older drafts may only have a template ID. Keep the editable prompt.
  }
}

type DraftOptions = {
  active: boolean;
  cloudGuest: boolean;
  cloudAccountEpoch: number;
  chatId: string | null;
  applyPendingHandoff: () => void;
  resetLandingEditor?: () => void;
  onNotice?: (message: string) => void;
};
const key = 'om:studio:landing-draft:v1';

function logoutRevision() {
  return safeLocalStorage()?.getItem(STUDIO_LOGOUT_REVISION) ?? null;
}

function readDraft(): StoredDraft | null {
  try {
    const storage = safeSessionStorage();
    const saved: StoredDraft | null = JSON.parse(storage?.getItem(key) ?? 'null');
    if (!saved) return null;
    const { owner, payload, revision } = saved;
    if (owner?.appUserId && owner.workspaceId && revision === logoutRevision() &&
      typeof payload?.prompt === 'string' && payload.requestId && payload.autoSend === false &&
      (!payload.attachments || Array.isArray(payload.attachments))) return saved;
    storage?.removeItem(key);
  } catch {
    // fail-open: unreadable drafts cannot populate the composer.
  }
  return null;
}

function saveDraft(draft: StoredDraft) {
  try {
    const storage = safeSessionStorage();
    if (!storage || draft.revision !== logoutRevision()) return false;
    const encoded = JSON.stringify(draft);
    storage.setItem(key, encoded);
    return storage.getItem(key) === encoded;
  } catch {
    // fail-open: keep the original in IndexedDB for recovery.
    return false;
  }
}

function removeDraft(id?: string) {
  if (id && readDraft()?.payload.requestId !== id) return;
  try { safeSessionStorage()?.removeItem(key); } catch { /* Storage can become unavailable. */ }
}

export function useLandingDraft(options: DraftOptions, identify: () => Promise<HostedAccountIdentity | 'signed-out' | null>) {
  const { active, cloudGuest, cloudAccountEpoch, chatId } = options;
  const latest = useRef(options);
  latest.current = options;
  const editor = useRef<LandingEditor | null>(null);
  const current = useRef<StoredDraft | null>(null);
  const clear = useCallback((id?: string) => {
    if (!id || id === current.current?.payload.requestId) current.current = null;
    removeDraft(id);
  }, []);
  const leave = useCallback(() => {
    const id = current.current?.payload.requestId;
    clear();
    if (id && id === editor.current?.requestId) latest.current.resetLandingEditor?.();
  }, [clear]);
  useEffect(() => subscribePrivateStorageInvalidation(leaving => { if (leaving) leave(); }), [leave]);

  const failed = useRef(false);
  const persist = useCallback((draft: StoredDraft, temporary = false) => {
    const saved = !temporary && saveDraft(draft);
    if (!saved && !failed.current) latest.current.onNotice?.('Your prompt was not saved. Copy it before leaving this page.');
    failed.current = !saved;
    return saved;
  }, []);

  // Record the click before clearing the editor. A reload can outlive the response.
  const prepare = useCallback((draft: StoredDraft): NonNullable<LandingEntry[typeof landingRequest]> => (prompt, attachments, game) => {
    if (draft !== current.current || !draft.payload.requestId) return false;
    const files = JSON.stringify(attachments);
    const prior = draft.submitted;
    const same = prior && prior.prompt === prompt && prior.files === files && (!game || prior.gameKey === game.key);
    const id = same ? prior.id : game?.id ?? (prior ? crypto.randomUUID() : draft.payload.requestId);
    draft.submitted = { id, prompt, files, gameKey: same ? prior.gameKey : game?.key, example: game?.example ?? undefined };
    draft.payload = { ...draft.payload, prompt: originalPrompt(prompt, draft.submitted), attachments };
    return persist(draft) && id;
  }, [persist]);

  const sourceId = useCallback((requestId: string) => {
    const draft = current.current;
    return draft?.submitted?.id === requestId ? draft.payload.requestId! : requestId;
  }, []);

  const restore = useCallback((saved: StoredDraft) => {
    current.current = saved;
    const { prompt, attachments, requestId, mode, contextTags, hiddenInstructions } = saved.payload;
    const entry = { prompt, attachments, requestId, mode, contextTags, hiddenInstructions, autoSend: false,
      newChat: true, [silentLandingRestore]: true, [landingRequest]: prepare(saved) };
    restoreGame(entry, saved.submitted);
    holdSuperAgentHandoff(entry);
    latest.current.applyPendingHandoff();
  }, [prepare]);

  const keepExisting = useCallback((id: string, owner: HostedAccountIdentity | null, queued: boolean) => {
    const snapshot = editor.current;
    if (snapshot?.occupied || snapshot?.hasLandingInput?.() || (!queued && snapshot?.busy)) return true;
    const stored = owner && !window.opener ? readDraft() : null;
    if (!owner || !stored || stored.payload.requestId === id || !sameHostedAccountIdentity(stored.owner, owner)) return false;
    // A previous visit can have a saved draft even before this page has rendered its text.
    restore(stored);
    return true;
  }, [restore]);

  useEffect(() => {
    if (cloudGuest) { leave(); return; }
    if (!active || chatId || window.opener) return;
    const url = currentGameUrl();
    if (!/\/agent\/?$/.test(url.pathname) || url.searchParams.has('prompt') || url.searchParams.has('remix') ||
      peekLandingHomeHandoffId(url.search)) return;
    const saved = readDraft();
    if (!saved) return;
    let cancelled = false;
    void identify().then(owner => {
      if (cancelled || currentGameUrl().href !== url.href || !owner) return;
      if (owner !== 'signed-out' && !owner.workspaceId) return;
      if (readDraft()?.payload.requestId !== saved.payload.requestId) return;
      if (owner === 'signed-out' || !sameHostedAccountIdentity(owner, saved.owner)) { leave(); return; }
      if (current.current || editor.current?.busy || editor.current?.occupied) return;
      if (pageOwnerChanged(owner)) {
        latest.current.onNotice?.('Switch back to the original account and workspace to retrieve your prompt.');
        return;
      }
      restore(saved);
    });
    return () => { cancelled = true; };
  }, [active, chatId, cloudAccountEpoch, cloudGuest, identify, leave, restore]);

  const remember = useCallback((
    owner: HostedAccountIdentity, payload: LandingEntry, temporary: boolean,
    uploads: (LandingEditor['attachments'][number] | null)[], previousSlots: number[],
  ) => {
    failed.current = false;
    // A retained source supplies pending files. The verified tab's editor owns subsequent text edits.
    const saved = !window.opener && readDraft();
    const uploadedSlots = uploads.flatMap((file, index) => file ? [index] : []);
    let submitted: StoredDraft['submitted'];
    if (saved && saved.payload.requestId === payload.requestId && sameHostedAccountIdentity(saved.owner, owner)) {
      submitted = saved.submitted;
      payload.prompt = saved.payload.prompt;
      // Only newly completed slots may extend the edited list, even across repeated partial retries.
      const completed = new Set(saved.uploadedSlots ?? previousSlots);
      const attachments = [...(saved.payload.attachments ?? [])];
      uploads.forEach((file, index) => {
        if (file && !completed.has(index) && !attachments.some(item => item.id === file.id)) attachments.push(file);
      });
      payload.attachments = attachments;
      payload.autoSend = false;
    }
    let revision;
    try { revision = logoutRevision(); } catch {
      // fail-open: keep the original and warn if the logout marker cannot be checked.
      temporary = true;
    }
    if (payload.autoSend && payload.requestId) {
      submitted = { id: payload.requestId, prompt: payload.prompt, files: JSON.stringify(payload.attachments ?? []) };
    }
    const draft = {
      owner, payload: { ...payload, autoSend: false }, revision: revision ?? null, uploadedSlots, submitted,
      pendingUploads: uploadedSlots.length < uploads.length,
    };
    restoreGame(payload, submitted);
    payload[landingRequest] = prepare(draft);
    current.current = draft;
    return persist(draft, temporary);
  }, [persist, prepare]);

  const onEditor = useCallback((state: LandingEditor) => {
    editor.current = state;
    const draft = current.current;
    if (!draft || state.busy || !state.requestId || draft.payload.requestId !== state.requestId) return;
    // A retained upload source still has the original text and files. Save even an empty edit until it retires.
    if (!state.prompt && !state.attachments.length && !draft.pendingUploads) {
      removeDraft(state.requestId);
      draft.payload = { requestId: state.requestId, prompt: '', autoSend: false, newChat: true };
      return;
    }
    const { attachments } = state;
    const prompt = originalPrompt(state.prompt, draft.submitted);
    if (!failed.current && draft.payload.prompt === prompt && draft.payload.attachments === attachments) return true;
    draft.payload = { ...draft.payload, prompt, attachments };
    return persist(draft);
  }, [persist]);

  return { remember, clear, onEditor, keepExisting, sourceId };
}
