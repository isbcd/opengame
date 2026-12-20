import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type {
  ChannelMessageRecord,
  ChannelPairingRecord,
  ChannelSessionRecord,
} from '../../../shared/channels.ts';
import type { ChannelCredentialCipher } from '../crypto.ts';
import type {
  ChannelOwner,
  ChannelStorePort,
  CreateChannelRecordInput,
  DecryptedChannel,
  StoredChannelRecord,
  UpdateChannelRecordPatch,
} from '../types.ts';

async function readJsonFile<T>(filePath: string, fallback: T): Promise<T> {
  try {
    const raw = await readFile(filePath, 'utf8');
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

async function writeAtomicJson(filePath: string, data: unknown): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const temp = `${filePath}.${randomUUID()}.tmp`;
  await writeFile(temp, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 });
  await rename(temp, filePath);
}

/**
 * File-backed channel store for local / desktop mode and deterministic tests.
 * Uses encrypted credential envelopes identical to the PostgreSQL store.
 */
export function createLocalChannelStore(dataDir: string, cipher: ChannelCredentialCipher): ChannelStorePort {
  const root = path.join(dataDir, 'channels');
  const channelsFile = path.join(root, 'channels.json');
  const sessionsFile = path.join(root, 'sessions.json');
  const pairingsFile = path.join(root, 'pairings.json');
  const messagesFile = path.join(root, 'messages.json');

  let chain: Promise<unknown> = Promise.resolve();
  const withLock = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = chain.then(fn, fn);
    chain = next.then(() => undefined, () => undefined);
    return next;
  };

  const hydrate = (row: StoredChannelRecord): DecryptedChannel => ({
    ...row,
    credentials: cipher.open(
      { workspaceId: row.workspaceId, ownerId: row.ownerId, channelId: row.id },
      { keyVersion: row.credentialsKeyVersion, encrypted: row.credentialsEncrypted },
    ),
  });

  const readChannels = () => readJsonFile<StoredChannelRecord[]>(channelsFile, []);
  const saveChannels = (rows: StoredChannelRecord[]) => writeAtomicJson(channelsFile, rows);
  const readSessions = () => readJsonFile<ChannelSessionRecord[]>(sessionsFile, []);
  const saveSessions = (rows: ChannelSessionRecord[]) => writeAtomicJson(sessionsFile, rows);
  const readPairings = () => readJsonFile<ChannelPairingRecord[]>(pairingsFile, []);
  const savePairings = (rows: ChannelPairingRecord[]) => writeAtomicJson(pairingsFile, rows);
  const readMessages = () => readJsonFile<ChannelMessageRecord[]>(messagesFile, []);
  const saveMessages = (rows: ChannelMessageRecord[]) => writeAtomicJson(messagesFile, rows);

  return {
    async listByOwner(owner: ChannelOwner) {
      const rows = await readChannels();
      return rows
        .filter((r) => r.workspaceId === owner.workspaceId && r.ownerId === owner.ownerId)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .slice(0, 100)
        .map(hydrate);
    },

    async getByOwner(owner: ChannelOwner, id: string) {
      const rows = await readChannels();
      const hit = rows.find((r) => r.id === id && r.workspaceId === owner.workspaceId && r.ownerId === owner.ownerId);
      return hit ? hydrate(hit) : null;
    },

    async getByIdPublic(id: string) {
      const rows = await readChannels();
      const hit = rows.find((r) => r.id === id);
      return hit ? hydrate(hit) : null;
    },

    async listEnabledPersistent() {
      const rows = await readChannels();
      return rows
        .filter((r) => r.enabled && (r.transport === 'websocket' || r.transport === 'polling' || r.transport === 'socket'))
        .slice(0, 200)
        .map(hydrate);
    },

    async create(input: CreateChannelRecordInput) {
      return withLock(async () => {
        const rows = await readChannels();
        const sealed = cipher.seal(
          { workspaceId: input.workspaceId, ownerId: input.ownerId, channelId: input.id },
          input.credentials,
        );
        const now = new Date().toISOString();
        const record: StoredChannelRecord = {
          id: input.id,
          workspaceId: input.workspaceId,
          ownerId: input.ownerId,
          platform: input.platform,
          name: input.name,
          enabled: input.enabled,
          transport: input.transport,
          config: input.config,
          credentialsKeyVersion: sealed.keyVersion,
          credentialsEncrypted: sealed.encrypted,
          webhookSecretHash: input.webhookSecretHash,
          botIdentity: input.botIdentity,
          status: 'disconnected',
          lastError: null,
          lastConnectedAt: null,
          lastEventAt: null,
          createdAt: now,
          updatedAt: now,
        };
        rows.push(record);
        await saveChannels(rows);
        return hydrate(record);
      });
    },

    async update(owner: ChannelOwner, id: string, patch: UpdateChannelRecordPatch) {
      return withLock(async () => {
        const rows = await readChannels();
        const idx = rows.findIndex((r) => r.id === id && r.workspaceId === owner.workspaceId && r.ownerId === owner.ownerId);
        if (idx < 0) return null;
        const current = rows[idx]!;
        let credentialsKeyVersion = current.credentialsKeyVersion;
        let credentialsEncrypted = current.credentialsEncrypted;
        if (patch.credentials !== undefined) {
          const sealed = cipher.seal(
            { workspaceId: owner.workspaceId, ownerId: owner.ownerId, channelId: id },
            patch.credentials,
          );
          credentialsKeyVersion = sealed.keyVersion;
          credentialsEncrypted = sealed.encrypted;
        }
        const next: StoredChannelRecord = {
          ...current,
          ...(patch.name !== undefined ? { name: patch.name } : {}),
          ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
          ...(patch.transport !== undefined ? { transport: patch.transport } : {}),
          ...(patch.config !== undefined ? { config: patch.config } : {}),
          ...(patch.webhookSecretHash !== undefined ? { webhookSecretHash: patch.webhookSecretHash } : {}),
          ...(patch.botIdentity !== undefined ? { botIdentity: patch.botIdentity } : {}),
          ...(patch.status !== undefined ? { status: patch.status } : {}),
          ...(patch.lastError !== undefined ? { lastError: patch.lastError } : {}),
          ...(patch.lastConnectedAt !== undefined ? { lastConnectedAt: patch.lastConnectedAt } : {}),
          ...(patch.lastEventAt !== undefined ? { lastEventAt: patch.lastEventAt } : {}),
          credentialsKeyVersion,
          credentialsEncrypted,
          updatedAt: new Date().toISOString(),
        };
        rows[idx] = next;
        await saveChannels(rows);
        return hydrate(next);
      });
    },

    async updateRuntimeState(id, patch) {
      await withLock(async () => {
        const rows = await readChannels();
        const idx = rows.findIndex((r) => r.id === id);
        if (idx < 0) return;
        const current = rows[idx]!;
        rows[idx] = {
          ...current,
          ...(patch.status !== undefined ? { status: patch.status } : {}),
          ...(patch.lastError !== undefined ? { lastError: patch.lastError } : {}),
          ...(patch.lastConnectedAt !== undefined ? { lastConnectedAt: patch.lastConnectedAt } : {}),
          ...(patch.lastEventAt !== undefined ? { lastEventAt: patch.lastEventAt } : {}),
          ...(patch.botIdentity !== undefined ? { botIdentity: patch.botIdentity } : {}),
          updatedAt: new Date().toISOString(),
        };
        await saveChannels(rows);
      });
    },

    async delete(owner: ChannelOwner, id: string) {
      return withLock(async () => {
        const rows = await readChannels();
        const next = rows.filter((r) => !(r.id === id && r.workspaceId === owner.workspaceId && r.ownerId === owner.ownerId));
        if (next.length === rows.length) return false;
        await saveChannels(next);
        const sessions = (await readSessions()).filter((s) => s.channelId !== id);
        await saveSessions(sessions);
        const pairings = (await readPairings()).filter((p) => p.channelId !== id);
        await savePairings(pairings);
        const messages = (await readMessages()).filter((m) => m.channelId !== id);
        await saveMessages(messages);
        return true;
      });
    },

    async getSession(channelId: string, externalThreadKey: string) {
      const rows = await readSessions();
      return rows.find((s) => s.channelId === channelId && s.externalThreadKey === externalThreadKey) ?? null;
    },

    async upsertSession(input) {
      return withLock(async () => {
        const rows = await readSessions();
        const now = new Date().toISOString();
        const idx = rows.findIndex((s) => s.channelId === input.channelId && s.externalThreadKey === input.externalThreadKey);
        const existing = idx >= 0 ? rows[idx] : undefined;
        const record: ChannelSessionRecord = {
          channelId: input.channelId,
          externalThreadKey: input.externalThreadKey,
          externalChatId: input.externalChatId,
          externalSenderId: input.externalSenderId,
          externalSenderName: input.externalSenderName ?? null,
          superAgentChatId: input.superAgentChatId,
          contextMeta: input.contextMeta ?? null,
          lastMessageAt: now,
          createdAt: existing?.createdAt ?? now,
          updatedAt: now,
        };
        if (idx >= 0) rows[idx] = record;
        else rows.push(record);
        await saveSessions(rows.slice(-500));
        return record;
      });
    },

    async deleteSession(channelId: string, externalThreadKey: string) {
      await withLock(async () => {
        const rows = await readSessions();
        await saveSessions(rows.filter((s) => !(s.channelId === channelId && s.externalThreadKey === externalThreadKey)));
      });
    },

    async listSessions(channelId: string, limit = 50) {
      const rows = await readSessions();
      return rows
        .filter((s) => s.channelId === channelId)
        .sort((a, b) => b.lastMessageAt.localeCompare(a.lastMessageAt))
        .slice(0, Math.min(100, Math.max(1, limit)));
    },

    async listPairings(channelId: string, limit = 50) {
      const rows = await readPairings();
      return rows
        .filter((p) => p.channelId === channelId)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .slice(0, Math.min(100, Math.max(1, limit)));
    },

    async findPendingPairingBySender(channelId: string, externalSenderId: string) {
      const rows = await readPairings();
      return rows
        .filter((p) => p.channelId === channelId && p.externalSenderId === externalSenderId && p.status === 'pending')
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0] ?? null;
    },

    async findPairingByCode(channelId: string, code: string) {
      const normalized = code.trim().toUpperCase();
      const rows = await readPairings();
      return rows.find((p) => p.channelId === channelId && p.code === normalized) ?? null;
    },

    async findPairingById(channelId: string, pairingId: string) {
      const rows = await readPairings();
      return rows.find((p) => p.channelId === channelId && p.id === pairingId) ?? null;
    },

    async createPairing(input) {
      return withLock(async () => {
        const rows = await readPairings();
        const now = new Date().toISOString();
        const record: ChannelPairingRecord = {
          id: randomUUID(),
          channelId: input.channelId,
          kind: input.kind,
          code: input.code.trim().toUpperCase(),
          externalSenderId: input.externalSenderId ?? null,
          externalSenderName: input.externalSenderName ?? null,
          role: input.role ?? 'collaborator',
          status: 'pending',
          expiresAt: input.expiresAt,
          createdAt: now,
          updatedAt: now,
        };
        rows.push(record);
        await savePairings(rows.slice(-500));
        return record;
      });
    },

    async updatePairingStatus(channelId: string, pairingId: string, status) {
      return withLock(async () => {
        const rows = await readPairings();
        const idx = rows.findIndex((p) => p.channelId === channelId && p.id === pairingId);
        if (idx < 0) return null;
        const next: ChannelPairingRecord = {
          ...rows[idx]!,
          status,
          updatedAt: new Date().toISOString(),
        };
        rows[idx] = next;
        await savePairings(rows);
        return next;
      });
    },

    async recordMessage(input) {
      return withLock(async () => {
        const rows = await readMessages();
        if (input.externalEventId && rows.some((m) => m.channelId === input.channelId && m.externalEventId === input.externalEventId)) {
          return rows.find((m) => m.channelId === input.channelId && m.externalEventId === input.externalEventId)!;
        }
        const record: ChannelMessageRecord = {
          id: randomUUID(),
          channelId: input.channelId,
          externalEventId: input.externalEventId ?? null,
          direction: input.direction,
          externalChatId: input.externalChatId,
          externalSenderId: input.externalSenderId ?? null,
          superAgentChatId: input.superAgentChatId ?? null,
          summary: input.summary.slice(0, 500),
          status: input.status,
          error: input.error ? input.error.slice(0, 500) : null,
          createdAt: new Date().toISOString(),
        };
        rows.push(record);
        await saveMessages(rows.slice(-500));
        return record;
      });
    },

    async listMessages(channelId: string, limit = 50) {
      const rows = await readMessages();
      return rows
        .filter((m) => m.channelId === channelId)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .slice(0, Math.min(100, Math.max(1, limit)));
    },
  };
}
