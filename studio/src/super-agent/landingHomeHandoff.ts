import type { SuperAgentHandoffPayload } from '../../../shared/capability-hub';
import type { SuperAgentContextTag, SuperAgentResourceAttachment } from '../../../shared/super-agent';
import { safeSessionStorage } from '../utils/safeStorage';

const LANDING_HOME_HANDOFF_DB = 'opendesign.home-studio-handoff.v1';
const LANDING_HOME_HANDOFF_STORE = 'drafts';
export const LANDING_HOME_HANDOFF_POINTER_KEY = 'opendesign.home-studio-handoff-id';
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

export interface StoredHandoffFile {
  name: string;
  type?: string;
  lastModified?: number;
  blob: Blob;
}

export interface LandingHomeHandoffRecord {
  id: string;
  createdAt: number;
  ownerKind?: 'authenticated' | 'guest';
  ownerAccountId?: string | null;
  prompt: string;
  studio?: string;
  mode?: SuperAgentHandoffPayload['mode'];
  model?: string;
  media?: Record<string, string>;
  files?: StoredHandoffFile[];
}

export interface ConsumedLandingHomeHandoff {
  id: string;
  ownerKind: 'authenticated' | 'guest';
  ownerAccountId: string | null;
  prompt: string;
  studio?: string;
  mode?: SuperAgentHandoffPayload['mode'];
  model?: string;
  media: Record<string, string>;
  files: File[];
}

export type HandoffAccountMatch = 'match' | 'mismatch' | 'pending';

export function extractUserIdFromSwrIdentity(identity: string | null | undefined): string | null {
  if (typeof identity !== 'string') return null;
  const trimmed = identity.trim();
  if (!trimmed) return null;
  const colonIdx = trimmed.indexOf(':');
  const userPart = colonIdx >= 0 ? trimmed.slice(0, colonIdx).trim() : trimmed;
  return userPart || null;
}

export function evaluateHandoffAccountMatch(
  handoff: Pick<ConsumedLandingHomeHandoff, 'ownerKind' | 'ownerAccountId'>,
  currentUserId: string | null,
): HandoffAccountMatch {
  if (handoff.ownerKind !== 'authenticated') return 'match';
  if (!currentUserId) return 'pending';
  if (!handoff.ownerAccountId || handoff.ownerAccountId !== currentUserId) return 'mismatch';
  return 'match';
}

function readPointerId(): string | null {
  try {
    const storage = safeSessionStorage();
    if (!storage) return null;
    const raw = storage.getItem(LANDING_HOME_HANDOFF_POINTER_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { id?: unknown; createdAt?: unknown } | null;
    if (!parsed || typeof parsed.id !== 'string' || !parsed.id.trim()) {
      storage.removeItem(LANDING_HOME_HANDOFF_POINTER_KEY);
      return null;
    }
    if (typeof parsed.createdAt === 'number' && Date.now() - parsed.createdAt > LANDING_HOME_HANDOFF_TTL_MS) {
      storage.removeItem(LANDING_HOME_HANDOFF_POINTER_KEY);
      return null;
    }
    return parsed.id.trim();
  } catch {
    // fail-open: unavailable or malformed session storage is treated as no pending handoff.
    return null;
  }
}

export function clearLandingHomeHandoffPointer(): void {
  try {
    safeSessionStorage()?.removeItem(LANDING_HOME_HANDOFF_POINTER_KEY);
  } catch {
    // fail-open: clearing the optional pointer must not block one-shot handoff cleanup.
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
  } catch {
    // fail-open: malformed query strings still fall back to the session pointer.
  }
  return readPointerId();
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
    } catch {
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
    } catch {
      // fail-open: skip one unreadable stored blob while preserving the remaining attachments.
    }
  }
  return files;
}

/**
 * Reads a landing homepage handoff record from same-origin IndexedDB without
 * deleting it yet. Call `deleteLandingHomeHandoff(id)` only after the handoff
 * is safely queued/prefilled or rejected on account mismatch.
 */
export async function readLandingHomeHandoff(id: string): Promise<ConsumedLandingHomeHandoff | null> {
  const trimmedId = id.trim();
  if (!trimmedId) return null;
  const db = await openHandoffDb();
  if (!db) return null;
  const record = await new Promise<LandingHomeHandoffRecord | null>(resolve => {
    try {
      const tx = db.transaction(LANDING_HOME_HANDOFF_STORE, 'readonly');
      const store = tx.objectStore(LANDING_HOME_HANDOFF_STORE);
      let found: LandingHomeHandoffRecord | null = null;
      const getReq = store.get(trimmedId);
      getReq.onsuccess = () => {
        found = (getReq.result as LandingHomeHandoffRecord | undefined) ?? null;
      };
      tx.oncomplete = () => {
        db.close();
        resolve(found);
      };
      tx.onerror = () => {
        db.close();
        resolve(null);
      };
      tx.onabort = () => {
        db.close();
        resolve(null);
      };
    } catch {
      try { db.close(); } catch { /* ignore */ }
      resolve(null);
    }
  });
  if (!record) return null;
  if (typeof record.createdAt === 'number' && Date.now() - record.createdAt > LANDING_HOME_HANDOFF_TTL_MS) {
    await deleteLandingHomeHandoff(trimmedId);
    return null;
  }
  const prompt = typeof record.prompt === 'string' ? record.prompt.trim() : '';
  const files = reviveFiles(record.files);
  if (!prompt && files.length === 0) return null;
  const mode = typeof record.mode === 'string' && VALID_MODES.has(record.mode as NonNullable<SuperAgentHandoffPayload['mode']>)
    ? record.mode as NonNullable<SuperAgentHandoffPayload['mode']>
    : undefined;
  const canonicalModel = normalizeLandingCloudModelId(record.model);
  return {
    id: record.id,
    ownerKind: record.ownerKind === 'authenticated' ? 'authenticated' : 'guest',
    ownerAccountId: typeof record.ownerAccountId === 'string' && record.ownerAccountId.trim()
      ? record.ownerAccountId.trim()
      : null,
    prompt,
    ...(typeof record.studio === 'string' && record.studio.trim() ? { studio: record.studio.trim() } : {}),
    ...(mode ? { mode } : {}),
    ...(canonicalModel ? { model: canonicalModel } : {}),
    media: normalizeMedia(record.media),
    files,
  };
}

export async function deleteLandingHomeHandoff(id: string): Promise<void> {
  clearLandingHomeHandoffPointer();
  const trimmedId = id.trim();
  if (!trimmedId) return;
  const db = await openHandoffDb();
  if (!db) return;
  await new Promise<void>(resolve => {
    try {
      const tx = db.transaction(LANDING_HOME_HANDOFF_STORE, 'readwrite');
      tx.objectStore(LANDING_HOME_HANDOFF_STORE).delete(trimmedId);
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onerror = () => { db.close(); resolve(); };
      tx.onabort = () => { db.close(); resolve(); };
    } catch {
      try { db.close(); } catch { /* ignore */ }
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
    autoSend: options?.autoSend ?? true,
    requestId: handoff.id,
  };
}
