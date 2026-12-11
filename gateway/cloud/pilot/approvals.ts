/**
 * OPEND-6604: provisional adapter for the OPEND-6792 §4.2 proposal.
 * This SDK surface is deliberately injection-only until the v1.2 contract and
 * Pilot's durable approval implementation are available. No HTTP fallback.
 */
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { APPROVAL_CONNECTION_MESSAGE, type SuperAgentApproval, type SuperAgentMessage, type SuperAgentPilotInput } from '../../../shared/super-agent.ts';
import { CloudTurnError } from './models.ts';

// Provisional wire types. Only this module knows Pilot approval field names.
type ApprovalRecord = {
  approvalId: string;
  status: 'pending' | 'approved' | 'declined' | 'expired' | 'cancelled' | 'superseded';
  model: string;
  quote: { credits: number };
  expiresAt: number;
};
type ApprovalSnapshot = { revision: number; approvals: ApprovalRecord[] };
type Decision = { decision: 'approve' | 'decline'; expectedRevision: number };
type Scope = Pick<SuperAgentPilotInput, 'sessionId' | 'requestId'>;

export interface PilotApprovalSdk {
  listApprovals(scope: Scope, signal: AbortSignal): Promise<ApprovalSnapshot>;
  decideApproval(scope: Scope, approvalId: string, decision: Decision, signal: AbortSignal): Promise<ApprovalSnapshot>;
}

export function pilotApprovalEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.OPENGAME_PILOT_MEDIA_APPROVALS === '1';
}

export { APPROVAL_CONNECTION_MESSAGE };
export const PILOT_APPROVAL_REQUEST_TIMEOUT_MS = 5_000;
const unavailable = () => new CloudTurnError(503, 'PILOT_APPROVAL_UNAVAILABLE', APPROVAL_CONNECTION_MESSAGE);
const noLongerPending = () => new CloudTurnError(409, 'APPROVAL_NOT_PENDING', 'Approval is no longer pending');

const CARD_PREFIX = 'pilot-approval:';
export const isPilotApprovalCardId = (id: unknown): id is string => typeof id === 'string' && id.startsWith(CARD_PREFIX);
const decisionSummary = (accepted: boolean) => accepted ? 'Paid media approved.' : 'Paid media declined.';
export const hasPilotApprovalReceipt = (messages: SuperAgentMessage[], id: string, accepted: boolean): boolean =>
  messages.some(message => message.id === id && message.toolEvent?.tool === 'paid_media_approval'
    && message.toolEvent.summary === decisionSummary(accepted));

function cardId(scope: Scope, item: ApprovalRecord): string {
  // Bind the click to the quote displayed on the card, not merely an operation ID.
  const binding = [scope.sessionId, scope.requestId, item.approvalId, item.model, item.quote.credits, item.expiresAt];
  return CARD_PREFIX + createHash('sha256').update(JSON.stringify(binding)).digest('hex');
}

function toCard(scope: Scope, item: ApprovalRecord): SuperAgentApproval {
  return {
    id: cardId(scope, item),
    kind: 'generation',
    title: 'Generate media',
    detail: '',
    estimatedCredits: item.quote.credits,
    target: item.model,
    singleUse: true,
  };
}

function validateSnapshot(value: ApprovalSnapshot): ApprovalSnapshot {
  if (!Number.isSafeInteger(value?.revision) || value.revision < 0 || !Array.isArray(value.approvals)) throw unavailable();
  const ids = new Set<string>();
  for (const item of value.approvals) {
    if (!item || typeof item.approvalId !== 'string' || !item.approvalId || ids.has(item.approvalId)
      || !['pending', 'approved', 'declined', 'expired', 'cancelled', 'superseded'].includes(item.status)
      || typeof item.model !== 'string' || !item.model || item.model.length > 200
      || !Number.isFinite(item.quote?.credits) || item.quote.credits < 0 || !Number.isFinite(item.expiresAt)) throw unavailable();
    ids.add(item.approvalId);
  }
  return value;
}

/** An abort also bounds SDK calls that fail to observe their signal. */
async function bounded<T>(signal: AbortSignal, call: (signal: AbortSignal) => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  let abort!: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    abort = () => reject(unavailable());
    signal.addEventListener('abort', abort, { once: true });
  });
  try {
    return await Promise.race([call(signal), cancelled]);
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

export type PilotApprovalView = { pending: SuperAgentApproval[]; receipts: SuperAgentMessage[]; unavailable: boolean };

/** One input, one independent polling loop; decision and list responses cannot overwrite each other out of order. */
export class PilotApprovalLoop {
  private readonly controller = new AbortController();
  private readonly signal: AbortSignal;
  private tail: Promise<unknown> = Promise.resolve();
  private current?: ApprovalSnapshot;
  private readonly polling: Promise<void>;

  private readonly options: {
    sdk: PilotApprovalSdk;
    scope: Scope;
    publish: (view: PilotApprovalView) => Promise<void>;
    mayDecide: (accepted: boolean) => Promise<boolean>;
    parent: AbortSignal;
    intervalMs?: number;
    timeoutMs?: number;
  };

  constructor(options: PilotApprovalLoop['options']) {
    this.options = options;
    this.signal = AbortSignal.any([options.parent, this.controller.signal]);
    this.polling = this.watch();
  }

  private serial<T>(run: () => Promise<T>): Promise<T> {
    const pending = this.tail.then(run);
    this.tail = pending.catch(() => {});
    return pending;
  }

  private async read(signal: AbortSignal): Promise<ApprovalSnapshot> {
    const snapshot = validateSnapshot(await bounded(AbortSignal.any([signal, AbortSignal.timeout(this.options.timeoutMs ?? PILOT_APPROVAL_REQUEST_TIMEOUT_MS)]),
      attempt => this.options.sdk.listApprovals(this.options.scope, attempt)));
    if (this.current && snapshot.revision < this.current.revision) throw unavailable();
    return snapshot;
  }

  private async apply(snapshot: ApprovalSnapshot) {
    this.current = snapshot;
    await this.options.publish({
      pending: snapshot.approvals.filter(item => item.status === 'pending' && item.expiresAt > Date.now())
        .map(item => toCard(this.options.scope, item)),
      receipts: snapshot.approvals.flatMap(item => {
        if (item.status !== 'approved' && item.status !== 'declined') return [];
        const id = cardId(this.options.scope, item);
        const now = Date.now();
        const summary = decisionSummary(item.status === 'approved');
        return [{
          id, role: 'tool', text: summary, createdAt: now,
          toolEvent: {
            callId: id, tool: 'paid_media_approval', label: 'Paid media approval',
            status: 'completed', summary, startedAt: now, finishedAt: now,
          },
        }];
      }),
      unavailable: false,
    });
  }

  private async degraded() {
    await this.options.publish({ pending: [], receipts: [], unavailable: true });
  }

  private async watch() {
    while (!this.signal.aborted) {
      await this.serial(async () => {
        try {
          await this.apply(await this.read(this.signal));
        } catch {
          if (!this.signal.aborted) await this.degraded();
        }
      }).catch(() => {});
      await delay(this.options.intervalMs ?? 1_000, undefined, { signal: this.signal }).catch(() => {});
    }
  }

  private async canDecide(accepted: boolean): Promise<boolean> {
    try {
      return !this.signal.aborted && await this.options.mayDecide(accepted) && !this.signal.aborted;
    } catch {
      throw unavailable();
    }
  }

  async answer(id: string, accepted: boolean) {
    return this.serial(async () => {
      if (!await this.canDecide(accepted)) throw noLongerPending();
      try {
        await this.apply(await this.read(this.signal));
      } catch {
        if (!this.signal.aborted) await this.degraded();
        throw unavailable();
      }
      const snapshot = this.current!;
      const item = snapshot.approvals.find(item => cardId(this.options.scope, item) === id);
      const expected = accepted ? 'approved' : 'declined';
      if (item?.status === expected) return; // The canonical receipt, including a retry after a lost response.
      if (!item || item.status !== 'pending' || item.expiresAt <= Date.now()) throw noLongerPending();
      if (!await this.canDecide(accepted)) throw noLongerPending();
      try {
        const result = validateSnapshot(await bounded(AbortSignal.any([this.signal, AbortSignal.timeout(this.options.timeoutMs ?? PILOT_APPROVAL_REQUEST_TIMEOUT_MS)]),
          signal => this.options.sdk.decideApproval(this.options.scope, item.approvalId, {
            decision: accepted ? 'approve' : 'decline', expectedRevision: snapshot.revision,
          }, signal)));
        if (result.revision <= snapshot.revision
          || result.approvals.find(record => cardId(this.options.scope, record) === id)?.status !== expected) throw unavailable();
        await this.apply(result);
      } catch (error) {
        if (!this.signal.aborted && error instanceof CloudTurnError && error.status === 409) {
          // An operation may have expired or another decision won. Reconcile the full
          // snapshot; do not remove independent pending cards on a known conflict.
          try {
            await this.apply(await this.read(this.signal));
          } catch {
            if (!this.signal.aborted) await this.degraded();
            throw unavailable();
          }
          if (this.current?.approvals.some(record => cardId(this.options.scope, record) === id && record.status === expected)) return;
          throw noLongerPending();
        }
        // A failed response does not establish a decision. Only re-reading Pilot can establish what happened.
        if (!this.signal.aborted) await this.degraded();
        throw unavailable();
      }
    });
  }

  async close(terminal = false) {
    this.controller.abort();
    await this.polling;
    await this.tail;
    if (terminal && !this.options.parent.aborted) {
      // The final decision may have been committed just as the turn completed.
      await this.read(this.options.parent).then(snapshot => this.apply(snapshot)).catch(() => {});
    }
  }
}

/** In-memory test SDK: per-input snapshots, CAS decisions and canonical terminal receipts. Never wired in production. */
export class MockPilotApprovalSdk implements PilotApprovalSdk {
  readonly inputs = new Map<string, ApprovalSnapshot>();
  readonly decisions: Array<{ scope: Scope; approvalId: string; body: Decision }> = [];

  seed(scope: Scope, snapshot: ApprovalSnapshot) {
    this.inputs.set(JSON.stringify([scope.sessionId, scope.requestId]), structuredClone(snapshot));
  }

  async listApprovals(scope: Scope, signal: AbortSignal): Promise<ApprovalSnapshot> {
    signal.throwIfAborted();
    return structuredClone(this.inputs.get(JSON.stringify([scope.sessionId, scope.requestId])) ?? { revision: 0, approvals: [] });
  }

  async decideApproval(scope: Scope, approvalId: string, body: Decision, signal: AbortSignal): Promise<ApprovalSnapshot> {
    signal.throwIfAborted();
    const snapshot = structuredClone(this.inputs.get(JSON.stringify([scope.sessionId, scope.requestId])) ?? { revision: 0, approvals: [] });
    const record = snapshot.approvals.find(item => item.approvalId === approvalId);
    const status = body.decision === 'approve' ? 'approved' : 'declined';
    if (record?.status === status) return snapshot;
    if (!record || record.status !== 'pending' || record.expiresAt <= Date.now() || snapshot.revision !== body.expectedRevision) {
      throw noLongerPending();
    }
    this.decisions.push({ scope, approvalId, body });
    record.status = status;
    snapshot.revision += 1;
    this.seed(scope, snapshot);
    return snapshot;
  }
}
