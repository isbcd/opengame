import type { SuperAgentHandoffPayload } from '../../../shared/capability-hub';
import { openDesignModels } from '../../../shared/opendesign-models';
import type { SuperAgentContextTag, SuperAgentResourceAttachment } from '../../../shared/super-agent';
import { safeSessionStorage } from '../utils/safeStorage';

const LANDING_HOME_HANDOFF_DB = 'opendesign.home-studio-handoff.v1';
const LANDING_HOME_HANDOFF_STORE = 'drafts';
export const LANDING_HOME_HANDOFF_POINTER_KEY = 'opendesign.home-studio-handoff-id';
const LANDING_HOME_TAB_ID_KEY = 'opendesign.home-studio-tab-id';
const LANDING_HOME_HANDOFF_TTL_MS = 15 * 60 * 1000;

export const LANDING_HOME_QUERY_PARAMS = [
  'home_handoff',
  'new_session',
  'auto_send',
  'source',
  'model',
  'ratio',
  'duration',
  'resolution',
  'sampleRate',
  'material',
  'texture',
  'quality',
  'format',
] as const;

const VALID_MODES = new Set<NonNullable<SuperAgentHandoffPayload['mode']>>([
  'game', 'design', 'website', 'motion', 'deck', 'image', 'media', 'audio',
]);

const CLOUD_MODEL_ID_ALIASES: Readonly<Record<string, string>> = {
  'gpt-image-2-6-flare': 'gpt-image-2.6-flare',
  'seedream-5-5': 'seedream-5.5',
  'seedance-2-5': 'doubao-seedance-2-5-260628',
  'wan-2-7': 'wan-2.7',
};

function normalizeLandingCloudModelId(model: unknown): string | undefined {
  if (typeof model !== 'string') return undefined;
  const trimmed = model.trim();
  if (!trimmed) return undefined;
  return CLOUD_MODEL_ID_ALIASES[trimmed] ?? trimmed;
}

const MEDIA_PARAM_LABELS: ReadonlyArray<readonly [string, string]> = [
  ['ratio', 'Aspect ratio'],
  ['duration', 'Duration'],
  ['resolution', 'Resolution'],
  ['sampleRate', 'Sample rate'],
  ['material', 'Material'],
  ['texture', 'Texture'],
  ['quality', 'Quality'],
  ['format', 'Format'],
];

type LandingHandoffOwnerKind = 'authenticated' | 'guest' | 'unknown';

interface StoredHandoffFile {
  name: string;
  type?: string;
  lastModified?: number;
  blob: Blob;
}

interface LandingHomeHandoffRecord {
  id: string;
  createdAt: number;
  ownerKind?: 'authenticated' | 'guest' | 'unknown';
  ownerAccountId?: string | null;
  rollout?: { autoSend?: unknown } | null;
  processingTabId?: string;
  processingAt?: number;
  prompt: string;
  studio?: string;
  mode?: SuperAgentHandoffPayload['mode'];
  model?: string;
  media?: Record<string, string>;
  files?: StoredHandoffFile[];
}

export interface ConsumedLandingHomeHandoff {
  id: string;
  createdAt?: number;
  ownerKind: LandingHandoffOwnerKind;
  ownerAccountId: string | null;
  rolloutAutoSend: boolean;
  prompt: string;
  studio?: string;
  mode?: SuperAgentHandoffPayload['mode'];
  model?: string;
  media: Record<string, string>;
  files: File[];
}

type HandoffAccountMatch = 'match' | 'mismatch' | 'pending' | 'unverified';

type ClaimLandingHomeHandoffResult =
  | { status: 'missing' }
  | { status: 'claimed-by-other' }
  | { status: 'claimed'; record: ConsumedLandingHomeHandoff; canAutoSend: boolean };

function closeDbQuietly(db: IDBDatabase): void {
  try {
    db.close();
  } catch (error) {
    console.warn('[landingHomeHandoff] failed to close IndexedDB handle', error);
  }
}

export function isHandoffExpired(createdAt: unknown): boolean {
  return typeof createdAt !== 'number' || !Number.isFinite(createdAt) || Date.now() - createdAt >= LANDING_HOME_HANDOFF_TTL_MS;
}

/**
 * Checks whether a landing-page model ID/label belongs to the media (image/video/audio)
 * model catalog rather than a chat/text Agent model.
 */
export function isKnownLandingMediaModel(
  model: string | undefined,
  mode?: SuperAgentHandoffPayload['mode'],
): boolean {
  const canonical = normalizeLandingCloudModelId(model);
  if (!canonical) return false;
  const wanted = canonical.toLowerCase();
  const matched = openDesignModels.find(
    entry => entry.modelId.toLowerCase() === wanted || entry.label.toLowerCase() === wanted,
  );
  if (!matched) return false;
  if (mode === 'image') return matched.modality === 'image';
  if (mode === 'audio') return matched.modality === 'audio';
  if (mode === 'media') return matched.modality === 'video' || matched.modality === 'image' || matched.modality === 'audio';
  return true;
}

function readPointerId(): string | null {
  const storage = safeSessionStorage();
  if (!storage) return null;
  try {
    const raw = storage.getItem(LANDING_HOME_HANDOFF_POINTER_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { id?: unknown; createdAt?: unknown } | null;
    if (!parsed || typeof parsed.id !== 'string' || !parsed.id.trim()) {
      storage.removeItem(LANDING_HOME_HANDOFF_POINTER_KEY);
      return null;
    }
    if (isHandoffExpired(parsed.createdAt)) {
      storage.removeItem(LANDING_HOME_HANDOFF_POINTER_KEY);
      return null;
    }
    return parsed.id.trim();
  } catch (error) {
    console.warn('[landingHomeHandoff] failed to read handoff pointer', error);
    return null;
  }
}

export function getOrCreateLandingTabId(): string {
  const storage = safeSessionStorage();
  if (storage) {
    try {
      const existing = storage.getItem(LANDING_HOME_TAB_ID_KEY)?.trim();
      if (existing) return existing;
      const created = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `tab-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
      storage.setItem(LANDING_HOME_TAB_ID_KEY, created);
      return created;
    } catch (error) {
      console.warn('[landingHomeHandoff] failed to persist tab id', error);
    }
  }
  return `tab-${Date.now().toString(36)}`;
}

/**
 * Guest handoffs may only auto-send inside the same browser tab that wrote the
 * sessionStorage pointer before sign-in (prevents a copied link in another tab
 * on a shared machine from auto-spending another user's credits).
 */
export function isGuestHandoffAuthorizedInCurrentTab(handoffId: string): boolean {
  // Reject tabs opened via `window.open` with a live opener, which clone sessionStorage.
  if (typeof window !== 'undefined' && window.opener !== null) return false;
  const pointer = readPointerId();
  return Boolean(pointer && pointer === handoffId.trim());
}

export function clearLandingHomeHandoffPointer(expectedId?: string): void {
  const storage = safeSessionStorage();
  if (!storage) return;
  try {
    if (expectedId) {
      const current = readPointerId();
      if (current && current !== expectedId.trim()) return;
    }
    storage.removeItem(LANDING_HOME_HANDOFF_POINTER_KEY);
  } catch (error) {
    console.warn('[landingHomeHandoff] failed to clear handoff pointer', error);
  }
}

/**
 * Detects a pending same-origin landing homepage handoff from either the URL
 * (`?home_handoff=<id>`) or the same-tab `sessionStorage` pointer written right
 * before sign-in.
 */
export function peekLandingHomeHandoffId(search: string): string | null {
  try {
    const params = new URLSearchParams(search);
    const fromUrl = params.get('home_handoff')?.trim();
    if (fromUrl) return fromUrl;
  } catch (error) {
    console.warn('[landingHomeHandoff] failed to parse URL search', error);
  }
  return readPointerId();
}

/**
 * Compares the landing draft's owner against the authenticated Studio account's
 * `appUserId` (never Studio's internal `user.id`).
 * - Explicit `guest`: allowed (`'match'`).
 * - Explicit `authenticated`: waits (`'pending'`) until `currentAppUserId` is loaded,
 *   then requires exact equality with `ownerAccountId` (otherwise `'mismatch'`).
 * - Missing/unrecognized `ownerKind`: `'unverified'` (prefill only, never auto-send).
 */
export function evaluateHandoffAccountMatch(
  handoff: Pick<ConsumedLandingHomeHandoff, 'ownerKind' | 'ownerAccountId'>,
  currentAppUserId: string | null | undefined,
): HandoffAccountMatch {
  if (handoff.ownerKind === 'guest') return 'match';
  if (handoff.ownerKind === 'unknown') return 'unverified';
  const normalizedCurrent = typeof currentAppUserId === 'string' && currentAppUserId.trim()
    ? currentAppUserId.trim()
    : null;
  if (!normalizedCurrent) return 'pending';
  if (!handoff.ownerAccountId || handoff.ownerAccountId !== normalizedCurrent) return 'mismatch';
  return 'match';
}

function openHandoffDb(): Promise<IDBDatabase | null> {
  return new Promise(resolve => {
    try {
      if (typeof indexedDB === 'undefined') {
        resolve(null);
        return;
      }
      const req = indexedDB.open(LANDING_HOME_HANDOFF_DB, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(LANDING_HOME_HANDOFF_STORE)) {
          db.createObjectStore(LANDING_HOME_HANDOFF_STORE, { keyPath: 'id' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
      req.onblocked = () => resolve(null);
    } catch (error) {
      console.warn('[landingHomeHandoff] failed to open IndexedDB', error);
      resolve(null);
    }
  });
}

function normalizeMedia(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== 'object') return {};
  const result: Record<string, string> = {};
  for (const [key] of MEDIA_PARAM_LABELS) {
    const value = (raw as Record<string, unknown>)[key];
    if (typeof value === 'string' && value.trim()) {
      result[key] = value.trim();
    }
  }
  return result;
}

function reviveFiles(stored: unknown): File[] {
  if (!Array.isArray(stored)) return [];
  const files: File[] = [];
  for (const entry of stored) {
    if (!entry || typeof entry !== 'object') continue;
    const rec = entry as Partial<StoredHandoffFile>;
    if (!rec.blob || typeof rec.name !== 'string' || !rec.name) continue;
    try {
      if (typeof File !== 'undefined') {
        files.push(new File([rec.blob], rec.name, {
          type: typeof rec.type === 'string' ? rec.type : rec.blob.type,
          lastModified: typeof rec.lastModified === 'number' ? rec.lastModified : Date.now(),
        }));
      }
    } catch (error) {
      console.warn('[landingHomeHandoff] skipped unreadable attachment blob', error);
    }
  }
  return files;
}

function normalizeOwnerKind(raw: unknown): LandingHandoffOwnerKind {
  if (raw === 'authenticated') return 'authenticated';
  if (raw === 'guest') return 'guest';
  return 'unknown';
}

export function isRolloutAutoSendEnabled(rollout: unknown): boolean {
  return Boolean(
    rollout !== null &&
    typeof rollout === 'object' &&
    (rollout as { autoSend?: unknown }).autoSend === true,
  );
}

function toConsumedRecord(record: LandingHomeHandoffRecord): ConsumedLandingHomeHandoff | null {
  const prompt = typeof record.prompt === 'string' ? record.prompt : '';
  const files = reviveFiles(record.files);
  if (!prompt.trim() && files.length === 0) return null;
  const mode = typeof record.mode === 'string' && VALID_MODES.has(record.mode as NonNullable<SuperAgentHandoffPayload['mode']>)
    ? record.mode as NonNullable<SuperAgentHandoffPayload['mode']>
    : undefined;
  const canonicalModel = normalizeLandingCloudModelId(record.model);
  return {
    id: record.id,
    createdAt: record.createdAt,
    ownerKind: normalizeOwnerKind(record.ownerKind),
    ownerAccountId: typeof record.ownerAccountId === 'string' && record.ownerAccountId.trim()
      ? record.ownerAccountId.trim()
      : null,
    rolloutAutoSend: isRolloutAutoSendEnabled(record.rollout),
    prompt,
    ...(typeof record.studio === 'string' && record.studio.trim() ? { studio: record.studio.trim() } : {}),
    ...(mode ? { mode } : {}),
    ...(canonicalModel ? { model: canonicalModel } : {}),
    media: normalizeMedia(record.media),
    files,
  };
}

/**
 * Peeks a landing handoff record without claiming or deleting it (used to verify
 * account ownership before acquiring the cross-tab processing lock).
 */
export async function readLandingHomeHandoff(id: string): Promise<ConsumedLandingHomeHandoff | null> {
  const trimmedId = id.trim();
  if (!trimmedId) return null;
  const db = await openHandoffDb();
  if (!db) return null;
  const record = await new Promise<LandingHomeHandoffRecord | null>(resolve => {
    try {
      const tx = db.transaction(LANDING_HOME_HANDOFF_STORE, 'readonly');
      let found: LandingHomeHandoffRecord | null = null;
      const getReq = tx.objectStore(LANDING_HOME_HANDOFF_STORE).get(trimmedId);
      getReq.onsuccess = () => {
        found = (getReq.result as LandingHomeHandoffRecord | undefined) ?? null;
      };
      tx.oncomplete = () => { closeDbQuietly(db); resolve(found); };
      tx.onerror = () => { closeDbQuietly(db); resolve(null); };
      tx.onabort = () => { closeDbQuietly(db); resolve(null); };
    } catch (error) {
      console.warn('[landingHomeHandoff] failed to read IndexedDB record', error);
      closeDbQuietly(db);
      resolve(null);
    }
  });
  if (!record) return null;
  if (isHandoffExpired(record.createdAt)) {
    await deleteLandingHomeHandoff(trimmedId);
    return null;
  }
  return toConsumedRecord(record);
}

/**
 * Atomically claims a handoff record in a single `readwrite` IndexedDB transaction:
 * - First tab to claim marks `processingTabId = tabId` and gets `canAutoSend: true`.
 * - A second tab opening the same link sees `processingTabId !== tabId` and gets
 *   `claimed-by-other` so only one tab ever sends.
 * - The same tab refreshing mid-upload sees `processingTabId === tabId` and gets
 *   `canAutoSend: false` (prefill only, no duplicate send).
 */
export async function claimLandingHomeHandoff(
  id: string,
  tabId: string,
): Promise<ClaimLandingHomeHandoffResult> {
  const trimmedId = id.trim();
  if (!trimmedId) return { status: 'missing' };
  const db = await openHandoffDb();
  if (!db) return { status: 'missing' };
  return new Promise<ClaimLandingHomeHandoffResult>(resolve => {
    let outcome: ClaimLandingHomeHandoffResult = { status: 'missing' };
    try {
      const tx = db.transaction(LANDING_HOME_HANDOFF_STORE, 'readwrite');
      const store = tx.objectStore(LANDING_HOME_HANDOFF_STORE);
      const getReq = store.get(trimmedId);
      getReq.onsuccess = () => {
        const raw = (getReq.result as LandingHomeHandoffRecord | undefined) ?? null;
        if (!raw) {
          outcome = { status: 'missing' };
          return;
        }
        if (isHandoffExpired(raw.createdAt)) {
          store.delete(trimmedId);
          outcome = { status: 'missing' };
          return;
        }
        const parsed = toConsumedRecord(raw);
        if (!parsed) {
          store.delete(trimmedId);
          outcome = { status: 'missing' };
          return;
        }
        if (raw.processingTabId) {
          if (raw.processingTabId !== tabId) {
            outcome = { status: 'claimed-by-other' };
            return;
          }
          outcome = { status: 'claimed', record: parsed, canAutoSend: false };
          return;
        }
        store.put({
          ...raw,
          processingTabId: tabId,
          processingAt: Date.now(),
        });
        outcome = { status: 'claimed', record: parsed, canAutoSend: true };
      };
      tx.oncomplete = () => { closeDbQuietly(db); resolve(outcome); };
      tx.onerror = () => { closeDbQuietly(db); resolve({ status: 'missing' }); };
      tx.onabort = () => { closeDbQuietly(db); resolve({ status: 'missing' }); };
    } catch (error) {
      console.warn('[landingHomeHandoff] failed to claim IndexedDB record', error);
      closeDbQuietly(db);
      resolve({ status: 'missing' });
    }
  });
}

export async function deleteLandingHomeHandoff(id: string): Promise<void> {
  const trimmedId = id.trim();
  clearLandingHomeHandoffPointer(trimmedId || undefined);
  if (!trimmedId) return;
  const db = await openHandoffDb();
  if (!db) return;
  await new Promise<void>(resolve => {
    try {
      const tx = db.transaction(LANDING_HOME_HANDOFF_STORE, 'readwrite');
      tx.objectStore(LANDING_HOME_HANDOFF_STORE).delete(trimmedId);
      tx.oncomplete = () => { closeDbQuietly(db); resolve(); };
      tx.onerror = () => { closeDbQuietly(db); resolve(); };
      tx.onabort = () => { closeDbQuietly(db); resolve(); };
    } catch (error) {
      console.warn('[landingHomeHandoff] failed to delete IndexedDB record', error);
      closeDbQuietly(db);
      resolve();
    }
  });
}

export function buildLandingHomeHandoffPayload(
  handoff: ConsumedLandingHomeHandoff,
  attachments: SuperAgentResourceAttachment[],
  options?: { autoSend?: boolean },
): SuperAgentHandoffPayload {
  const contextTags: SuperAgentContextTag[] = [];
  const instructionLines: string[] = [];

  const canonicalModel = normalizeLandingCloudModelId(handoff.model);
  if (canonicalModel) {
    contextTags.push({
      kind: 'param',
      label: canonicalModel,
      source: 'explicit',
      optionKey: 'model',
    });
    instructionLines.push(`Preferred model selected on landing page: ${canonicalModel}`);
  }
  for (const [key, label] of MEDIA_PARAM_LABELS) {
    const value = handoff.media[key];
    if (!value) continue;
    contextTags.push({
      kind: 'param',
      label: value,
      source: 'explicit',
      optionKey: key,
    });
    instructionLines.push(`${label}: ${value}`);
  }

  const hiddenInstructions = instructionLines.length > 0
    ? `[Landing Home Composer Parameters]\n${instructionLines.join('\n')}`
    : undefined;

  return {
    prompt: handoff.prompt,
    ...(handoff.mode ? { mode: handoff.mode } : {}),
    ...(attachments.length > 0 ? { attachments } : {}),
    ...(contextTags.length > 0 ? { contextTags } : {}),
    ...(hiddenInstructions ? { hiddenInstructions } : {}),
    newChat: true,
    autoSend: options?.autoSend === true && handoff.rolloutAutoSend === true,
    requestId: handoff.id,
  };
}
