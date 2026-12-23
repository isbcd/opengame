import { randomUUID } from 'node:crypto';
import { and, desc, eq, inArray, or, sql } from 'drizzle-orm';
import type { CloudDataOwner } from '../../shared/cloud-data-dir.ts';
import {
  BUILTIN_WORKFLOW_APPS,
  WORKFLOW_APP_LIMITS,
  findBuiltInWorkflowApp,
  normalizeWorkflowAppSlug,
  type CreateWorkflowAppInput,
  type WorkflowAppConfig,
  type WorkflowAppDefinition,
  type WorkflowAppQueueScope,
  type WorkflowAppRunInput,
  type WorkflowAppRunMode,
  type WorkflowAppRunRecord,
  type WorkflowAppRunState,
  type WorkflowAppRunStatus,
  type WorkflowAppShotState,
} from '../../shared/workflow-apps.ts';
import { CloudError } from '../contracts/errors.ts';
import type { Database } from '../db/client.ts';
import { asInsert, asUpdate } from '../db/helpers.ts';
import {
  workflowAppRuns,
  workflowApps,
  type WorkflowAppActorSnapshot,
  type WorkflowAppRow,
  type WorkflowAppRunRow,
} from '../db/schema/workflow-apps.ts';

export interface ClaimedWorkflowAppRun {
  readonly run: WorkflowAppRunRecord;
  readonly actorSnapshot: WorkflowAppActorSnapshot | null;
}

export interface CreateWorkflowRunParams {
  readonly runId?: string;
  readonly batchId: string;
  readonly appSlug: string;
  readonly title: string;
  readonly mode: WorkflowAppRunMode;
  readonly input: WorkflowAppRunInput;
  readonly state: WorkflowAppRunState;
  readonly actorSnapshot: WorkflowAppActorSnapshot | null;
}

export interface UpdateWorkflowRunParams {
  readonly status?: WorkflowAppRunStatus;
  readonly currentStep?: string;
  readonly state?: WorkflowAppRunState;
  readonly errorMessage?: string | null;
  readonly creditsCharged?: number;
  readonly releaseLease?: boolean;
  readonly nextPollDelayMs?: number;
}

export interface ListWorkflowRunsOptions {
  readonly limit?: number;
  readonly scope?: WorkflowAppQueueScope;
}

export interface ClaimWorkflowRunOptions {
  readonly onlySteps?: readonly string[];
  readonly excludeSteps?: readonly string[];
}

export interface WorkflowAppsStore {
  listApps(workspaceId: string): Promise<WorkflowAppDefinition[]>;
  getApp(slug: string, workspaceId?: string): Promise<WorkflowAppDefinition | null>;
  createApp(owner: CloudDataOwner, input: CreateWorkflowAppInput): Promise<WorkflowAppDefinition>;

  createRuns(owner: CloudDataOwner, runs: readonly CreateWorkflowRunParams[]): Promise<WorkflowAppRunRecord[]>;
  listRuns(owner: CloudDataOwner, appSlug: string, options?: ListWorkflowRunsOptions): Promise<WorkflowAppRunRecord[]>;
  getRun(owner: CloudDataOwner, appSlug: string, runId: string): Promise<WorkflowAppRunRecord | null>;
  getRunWithActor(workspaceId: string, runId: string): Promise<ClaimedWorkflowAppRun | null>;

  /**
   * Atomically claims one runnable (`queued` or `running`) persisted run whose lease has expired,
   * using `FOR UPDATE SKIP LOCKED` in PostgreSQL so multiple worker replicas never double-advance a run.
   */
  claimNextRunnableRun(
    workerId: string,
    leaseMs?: number,
    options?: ClaimWorkflowRunOptions,
  ): Promise<ClaimedWorkflowAppRun | null>;
  updateRunProgress(workspaceId: string, runId: string, patch: UpdateWorkflowRunParams): Promise<WorkflowAppRunRecord | null>;
  confirmRunCheckpoint(
    owner: CloudDataOwner,
    appSlug: string,
    runId: string,
    feedback?: string,
  ): Promise<WorkflowAppRunRecord | null>;
  confirmRunsBatch(
    owner: CloudDataOwner,
    appSlug: string,
    runIds?: readonly string[],
    feedback?: string,
  ): Promise<WorkflowAppRunRecord[]>;
  rerollTurnaround(
    owner: CloudDataOwner,
    appSlug: string,
    runId: string,
    adjustPrompt?: string,
  ): Promise<WorkflowAppRunRecord | null>;
  rerollShot(
    owner: CloudDataOwner,
    appSlug: string,
    runId: string,
    shotIndex: number,
    adjustPrompt?: string,
    options?: {
      readonly videoModel?: string;
      readonly retryAllFailed?: boolean;
    },
  ): Promise<WorkflowAppRunRecord | null>;
  retryStitch(owner: CloudDataOwner, appSlug: string, runId: string): Promise<WorkflowAppRunRecord | null>;
  cancelRun(owner: CloudDataOwner, appSlug: string, runId: string): Promise<WorkflowAppRunRecord | null>;
}

function toAppDefinition(row: WorkflowAppRow): WorkflowAppDefinition {
  return {
    slug: row.slug,
    name: row.name,
    headline: row.headline,
    subtitle: row.subtitle,
    category: row.category,
    uiMode: row.uiMode,
    orchestratorKind: row.orchestratorKind,
    designShareSlug: row.designShareSlug ?? null,
    visibility: row.visibility,
    published: row.published,
    builtIn: false,
    workspaceId: row.workspaceId ?? null,
    createdByUserId: row.createdByUserId ?? null,
    config: (row.config ?? {}) as WorkflowAppConfig,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function toRunRecord(row: WorkflowAppRunRow): WorkflowAppRunRecord {
  return {
    runId: row.runId,
    batchId: row.batchId,
    appSlug: row.appSlug,
    workspaceId: row.workspaceId,
    userId: row.userId,
    title: row.title,
    mode: row.mode,
    status: row.status,
    currentStep: row.currentStep,
    input: row.input,
    state: row.state,
    errorMessage: row.errorMessage ?? null,
    creditsCharged: row.creditsCharged,
    createdAtMs: Number(row.createdAtMs),
    updatedAtMs: Number(row.updatedAtMs),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function resolveSlugForCreate(input: CreateWorkflowAppInput): string {
  const candidate = input.slug?.trim() || `${input.name}-${randomUUID().slice(0, 6)}`;
  const normalized = normalizeWorkflowAppSlug(candidate) ?? `app-${randomUUID().slice(0, 8)}`;
  if (findBuiltInWorkflowApp(normalized)) {
    throw new CloudError('VERSION_CONFLICT', `Workflow app slug "${normalized}" is reserved by a built-in app`, {
      status: 409,
    });
  }
  return normalized;
}

function buildConfirmedState(existing: WorkflowAppRunRecord, feedback: string | undefined, nowIso: string): WorkflowAppRunState {
  return {
    ...existing.state,
    steps: existing.state.steps.map((step) =>
      step.status === 'awaiting_confirmation'
        ? { ...step, status: 'succeeded', finishedAt: nowIso, summary: feedback?.trim() || 'Confirmed by user' }
        : step,
    ),
    ...(existing.state.turnaround
      ? {
          turnaround: {
            ...existing.state.turnaround,
            confirmedAt: nowIso,
            ...(feedback?.trim() ? { feedback: feedback.trim() } : {}),
          },
        }
      : {}),
  };
}

function buildRerollTurnaroundState(
  existing: WorkflowAppRunRecord,
  adjustPrompt: string | undefined,
  nowIso: string,
): WorkflowAppRunState {
  const prev = existing.state.turnaround;
  const currentVersion = prev?.version ?? 1;
  const existingVersions = prev?.versions ?? [];
  const archived =
    (prev?.url || prev?.assetId) && !existingVersions.some((v) => v.version === currentVersion)
      ? [
          ...existingVersions,
          {
            version: currentVersion,
            prompt: prev.prompt,
            note: prev.feedback,
            mediaJobId: prev.mediaJobId,
            assetId: prev.assetId,
            versionId: prev.versionId,
            url: prev.url,
            createdAt: nowIso,
          },
        ]
      : [...existingVersions];

  const note = adjustPrompt?.trim() || prev?.feedback;
  return {
    ...existing.state,
    steps: existing.state.steps.map((step) => {
      if (step.id === 'turnaround') {
        return { ...step, status: 'pending', finishedAt: undefined, error: undefined, summary: `Regenerating V${currentVersion + 1}` };
      }
      if (step.id === 'confirm_turnaround' && existing.mode === 'confirm_turnaround') {
        return { ...step, status: 'pending', finishedAt: undefined };
      }
      return step;
    }),
    turnaround: {
      version: currentVersion + 1,
      prompt: prev?.prompt ?? '',
      status: 'pending',
      confirmedAt: existing.mode === 'confirm_turnaround' ? undefined : prev?.confirmedAt,
      ...(note ? { feedback: note } : {}),
      versions: archived,
    },
  };
}

function buildRerollShotState(
  existing: WorkflowAppRunRecord,
  shotIndex: number,
  adjustPrompt: string | undefined,
  nowIso: string,
  retryAllFailed = false,
): WorkflowAppRunState {
  const shots = existing.state.shots ?? [];
  const target = shots.find((s) => s.index === shotIndex);
  if (!retryAllFailed && !target) {
    throw new CloudError('NOT_FOUND', `Shot #${shotIndex} not found on run ${existing.runId}`, { status: 404 });
  }

  const shouldResetShot = (shot: WorkflowAppShotState): boolean =>
    retryAllFailed
      ? shot.status === 'failed' || shot.status === 'pending' || shot.index === shotIndex
      : shot.index === shotIndex;

  let resetCount = 0;
  let lastVersion = 2;
  const updatedShots = shots.map((shot) => {
    if (!shouldResetShot(shot)) return shot;
    resetCount += 1;
    const nextVersion = (shot.version || 1) + 1;
    lastVersion = nextVersion;
    const existingShotVersions = shot.versions ?? [];
    const currentShotVersion = shot.version || 1;
    const archived =
      (shot.url || shot.assetId) && !existingShotVersions.some((v) => v.version === currentShotVersion)
        ? [
            ...existingShotVersions,
            {
              version: currentShotVersion,
              mediaJobId: shot.mediaJobId,
              assetId: shot.assetId,
              versionId: shot.versionId,
              url: shot.url,
              createdAt: nowIso,
            },
          ]
        : [...existingShotVersions];
    const nextVisualPrompt =
      shot.index === shotIndex && adjustPrompt?.trim()
        ? `${shot.visualPrompt} Reroll refinement: ${adjustPrompt.trim()}.`
        : shot.visualPrompt;
    return {
      ...shot,
      version: nextVersion,
      visualPrompt: nextVisualPrompt,
      mediaJobId: undefined,
      assetId: undefined,
      versionId: undefined,
      url: undefined,
      status: 'pending' as const,
      progress: undefined,
      stage: undefined,
      error: undefined,
      versions: archived,
    };
  });

  if (resetCount === 0) {
    throw new CloudError('NOT_FOUND', `Shot #${shotIndex} not found on run ${existing.runId}`, { status: 404 });
  }

  // Clear previously stitched final/clean outputs so runner automatically re-stitches once shots finish.
  const nextOutputs = { ...existing.state.outputs };
  delete nextOutputs.final;
  delete nextOutputs.rough_cut;
  delete nextOutputs.clean;

  return {
    ...existing.state,
    shots: updatedShots,
    outputs: nextOutputs,
    steps: existing.state.steps.map((step) => {
      if (step.id === 'shots') {
        return {
          ...step,
          status: 'running',
          finishedAt: undefined,
          error: undefined,
          summary:
            retryAllFailed && resetCount > 1
              ? `Retrying ${resetCount} clips`
              : `Rerolling clip ${String(shotIndex).padStart(2, '0')} (v${lastVersion})`,
        };
      }
      if (step.id === 'stitch') {
        return { ...step, status: 'pending', finishedAt: undefined, error: undefined, summary: 'Pending auto re-stitch' };
      }
      return step;
    }),
  };
}

function buildRetryStitchState(existing: WorkflowAppRunRecord): WorkflowAppRunState {
  const shots = existing.state.shots ?? [];
  if (shots.length === 0 || !shots.every((s) => s.status === 'succeeded')) {
    throw new CloudError(
      'VERSION_CONFLICT',
      `Cannot retry stitch until all video clips have completed on run ${existing.runId}`,
      { status: 409 },
    );
  }
  const nextOutputs = { ...existing.state.outputs };
  delete nextOutputs.final;
  delete nextOutputs.rough_cut;
  delete nextOutputs.clean;
  return {
    ...existing.state,
    outputs: nextOutputs,
    steps: existing.state.steps.map((step) =>
      step.id === 'stitch'
        ? { ...step, status: 'pending', finishedAt: undefined, error: undefined, summary: 'Retrying FFmpeg stitch' }
        : step,
    ),
  };
}

export function createPgWorkflowAppsStore(db: Database): WorkflowAppsStore {
  return {
    async listApps(workspaceId) {
      const rows = await db
        .select()
        .from(workflowApps)
        .where(
          or(
            eq(workflowApps.workspaceId, workspaceId),
            and(eq(workflowApps.published, true), eq(workflowApps.visibility, 'public')),
          ),
        )
        .orderBy(desc(workflowApps.updatedAt));
      return [...BUILTIN_WORKFLOW_APPS, ...rows.map(toAppDefinition)];
    },

    async getApp(slug, workspaceId) {
      const builtIn = findBuiltInWorkflowApp(slug);
      if (builtIn) return builtIn;
      const [row] = await db.select().from(workflowApps).where(eq(workflowApps.slug, slug)).limit(1);
      if (!row) return null;
      if (row.visibility === 'workspace' && row.workspaceId !== workspaceId) {
        return null;
      }
      return toAppDefinition(row);
    },

    async createApp(owner, input) {
      const slug = resolveSlugForCreate(input);
      const name = input.name.trim().slice(0, WORKFLOW_APP_LIMITS.maxTitleChars);
      if (!name) {
        throw new CloudError('INVALID_ARGUMENT', 'Workflow app name is required', { status: 400 });
      }
      const [existing] = await db.select({ slug: workflowApps.slug }).from(workflowApps).where(eq(workflowApps.slug, slug)).limit(1);
      if (existing) {
        throw new CloudError('VERSION_CONFLICT', `Workflow app slug "${slug}" already exists`, { status: 409 });
      }
      const [inserted] = await db
        .insert(workflowApps)
        .values(
          asInsert(workflowApps, {
            slug,
            workspaceId: owner.workspaceId,
            createdByUserId: owner.userId,
            name,
            headline: (input.headline?.trim() || name).slice(0, 300),
            subtitle: (input.subtitle?.trim() || '').slice(0, 1000),
            category: (input.category?.trim() || 'Custom App').slice(0, 80),
            uiMode: input.uiMode ?? (input.designShareSlug ? 'design_share' : 'schema_form'),
            orchestratorKind: input.orchestratorKind ?? 'atomic_chain',
            designShareSlug: input.designShareSlug?.trim() || null,
            config: input.config ?? {},
            visibility: input.visibility ?? 'unlisted_link',
            published: true,
          }),
        )
        .returning();
      return toAppDefinition(inserted);
    },

    async createRuns(owner, runs) {
      if (runs.length === 0) return [];
      const nowMs = Date.now();
      const rows = await db
        .insert(workflowAppRuns)
        .values(
          runs.map((item, idx) =>
            asInsert(workflowAppRuns, {
              workspaceId: owner.workspaceId,
              userId: owner.userId,
              runId: item.runId ?? `run_${randomUUID().replace(/-/g, '').slice(0, 16)}`,
              batchId: item.batchId,
              appSlug: item.appSlug,
              title: item.title.trim().slice(0, WORKFLOW_APP_LIMITS.maxTitleChars) || `Run ${idx + 1}`,
              mode: item.mode,
              status: 'queued',
              currentStep: 'queued',
              input: item.input,
              state: item.state,
              actorSnapshot: item.actorSnapshot,
              errorMessage: null,
              creditsCharged: 0,
              leaseOwner: null,
              leaseUntil: null,
              createdAtMs: nowMs + idx,
              updatedAtMs: nowMs + idx,
            }),
          ),
        )
        .returning();
      return rows.map(toRunRecord);
    },

    async listRuns(owner, appSlug, options = {}) {
      const bounded = Math.max(1, Math.min(options.limit ?? 50, WORKFLOW_APP_LIMITS.maxRunsListed));
      const scope = options.scope ?? 'team';
      const predicate =
        scope === 'mine'
          ? and(
              eq(workflowAppRuns.workspaceId, owner.workspaceId),
              eq(workflowAppRuns.userId, owner.userId),
              eq(workflowAppRuns.appSlug, appSlug),
            )
          : and(
              eq(workflowAppRuns.workspaceId, owner.workspaceId),
              eq(workflowAppRuns.appSlug, appSlug),
            );
      const rows = await db
        .select()
        .from(workflowAppRuns)
        .where(predicate)
        .orderBy(desc(workflowAppRuns.createdAtMs))
        .limit(bounded);
      return rows.map(toRunRecord);
    },

    async getRun(owner, appSlug, runId) {
      const [row] = await db
        .select()
        .from(workflowAppRuns)
        .where(
          and(
            eq(workflowAppRuns.workspaceId, owner.workspaceId),
            eq(workflowAppRuns.appSlug, appSlug),
            eq(workflowAppRuns.runId, runId),
          ),
        )
        .limit(1);
      return row ? toRunRecord(row) : null;
    },

    async getRunWithActor(workspaceId, runId) {
      const [row] = await db
        .select()
        .from(workflowAppRuns)
        .where(and(eq(workflowAppRuns.workspaceId, workspaceId), eq(workflowAppRuns.runId, runId)))
        .limit(1);
      if (!row) return null;
      return { run: toRunRecord(row), actorSnapshot: row.actorSnapshot ?? null };
    },

    async claimNextRunnableRun(workerId, leaseMs = 60_000, options) {
      const leaseSec = Math.max(5, Math.ceil(leaseMs / 1000));
      const onlySteps = options?.onlySteps?.filter(Boolean) ?? [];
      const excludeSteps = options?.excludeSteps?.filter(Boolean) ?? [];
      const stepClause =
        onlySteps.length > 0
          ? sql`AND current_step IN (${sql.join(onlySteps.map((s) => sql`${s}`), sql`, `)})`
          : excludeSteps.length > 0
            ? sql`AND current_step NOT IN (${sql.join(excludeSteps.map((s) => sql`${s}`), sql`, `)})`
            : sql``;
      const [row] = await db
        .update(workflowAppRuns)
        .set(
          asUpdate(workflowAppRuns, {
            leaseOwner: workerId,
            leaseUntil: sql`now() + ${leaseSec} * interval '1 second'`,
            updatedAtMs: Date.now(),
            updatedAt: sql`now()`,
          }),
        )
        .where(
          sql`(workspace_id, run_id) IN (
            SELECT workspace_id, run_id
            FROM workflow_app_runs
            WHERE status IN ('queued', 'running')
              AND (lease_until IS NULL OR lease_until <= now())
              ${stepClause}
            ORDER BY updated_at_ms ASC
            LIMIT 1
            FOR UPDATE SKIP LOCKED
          )`,
        )
        .returning();
      if (!row) return null;
      return { run: toRunRecord(row), actorSnapshot: row.actorSnapshot ?? null };
    },

    async updateRunProgress(workspaceId, runId, patch) {
      const nowMs = Date.now();
      const delaySec =
        typeof patch.nextPollDelayMs === 'number' && patch.nextPollDelayMs > 0
          ? Math.max(1, Math.ceil(patch.nextPollDelayMs / 1000))
          : 0;
      const updateFields: Record<string, unknown> = {
        updatedAtMs: nowMs,
        updatedAt: sql`now()`,
      };
      if (patch.status !== undefined) updateFields.status = patch.status;
      if (patch.currentStep !== undefined) updateFields.currentStep = patch.currentStep;
      if (patch.state !== undefined) updateFields.state = patch.state;
      if (patch.errorMessage !== undefined) updateFields.errorMessage = patch.errorMessage;
      if (patch.creditsCharged !== undefined) updateFields.creditsCharged = patch.creditsCharged;
      if (patch.releaseLease) {
        updateFields.leaseOwner = null;
        updateFields.leaseUntil = delaySec > 0 ? sql`now() + ${delaySec} * interval '1 second'` : null;
      }
      const [row] = await db
        .update(workflowAppRuns)
        .set(asUpdate(workflowAppRuns, updateFields))
        .where(
          and(
            eq(workflowAppRuns.workspaceId, workspaceId),
            eq(workflowAppRuns.runId, runId),
            inArray(workflowAppRuns.status, ['queued', 'running', 'awaiting_confirmation']),
          ),
        )
        .returning();
      return row ? toRunRecord(row) : null;
    },

    async confirmRunCheckpoint(owner, appSlug, runId, feedback) {
      const existing = await this.getRun(owner, appSlug, runId);
      if (!existing) return null;
      if (existing.status !== 'awaiting_confirmation') {
        throw new CloudError('VERSION_CONFLICT', `Run ${runId} is not awaiting confirmation (status=${existing.status})`, {
          status: 409,
        });
      }
      const nowIso = new Date().toISOString();
      const nextState = buildConfirmedState(existing, feedback, nowIso);
      const [row] = await db
        .update(workflowAppRuns)
        .set(
          asUpdate(workflowAppRuns, {
            status: 'running',
            currentStep: 'shots',
            state: nextState,
            leaseOwner: null,
            leaseUntil: null,
            updatedAtMs: Date.now(),
            updatedAt: sql`now()`,
          }),
        )
        .where(
          and(
            eq(workflowAppRuns.workspaceId, owner.workspaceId),
            eq(workflowAppRuns.appSlug, appSlug),
            eq(workflowAppRuns.runId, runId),
            eq(workflowAppRuns.status, 'awaiting_confirmation'),
          ),
        )
        .returning();
      return row ? toRunRecord(row) : null;
    },

    async confirmRunsBatch(owner, appSlug, runIds, feedback) {
      const rows = await db
        .select()
        .from(workflowAppRuns)
        .where(
          and(
            eq(workflowAppRuns.workspaceId, owner.workspaceId),
            eq(workflowAppRuns.appSlug, appSlug),
            eq(workflowAppRuns.status, 'awaiting_confirmation'),
            ...(runIds && runIds.length > 0 ? [inArray(workflowAppRuns.runId, [...runIds])] : []),
          ),
        );
      const updated: WorkflowAppRunRecord[] = [];
      for (const row of rows) {
        const res = await this.confirmRunCheckpoint(owner, appSlug, row.runId, feedback);
        if (res) updated.push(res);
      }
      return updated;
    },

    async rerollTurnaround(owner, appSlug, runId, adjustPrompt) {
      const existing = await this.getRun(owner, appSlug, runId);
      if (!existing) return null;
      if (existing.status === 'cancelled') {
        throw new CloudError('VERSION_CONFLICT', `Cannot reroll turnaround on cancelled run ${runId}`, { status: 409 });
      }
      const nowIso = new Date().toISOString();
      const nextState = buildRerollTurnaroundState(existing, adjustPrompt, nowIso);
      const [row] = await db
        .update(workflowAppRuns)
        .set(
          asUpdate(workflowAppRuns, {
            status: 'running',
            currentStep: 'turnaround',
            state: nextState,
            errorMessage: null,
            leaseOwner: null,
            leaseUntil: null,
            updatedAtMs: Date.now(),
            updatedAt: sql`now()`,
          }),
        )
        .where(
          and(
            eq(workflowAppRuns.workspaceId, owner.workspaceId),
            eq(workflowAppRuns.appSlug, appSlug),
            eq(workflowAppRuns.runId, runId),
          ),
        )
        .returning();
      return row ? toRunRecord(row) : null;
    },

    async rerollShot(owner, appSlug, runId, shotIndex, adjustPrompt, options) {
      const existing = await this.getRun(owner, appSlug, runId);
      if (!existing) return null;
      if (existing.status === 'cancelled') {
        throw new CloudError('VERSION_CONFLICT', `Cannot reroll shot on cancelled run ${runId}`, { status: 409 });
      }
      const nowIso = new Date().toISOString();
      const nextVideoModel = options?.videoModel?.trim() || undefined;
      const nextInput = nextVideoModel ? { ...existing.input, videoModel: nextVideoModel } : existing.input;
      const nextState = buildRerollShotState(
        existing,
        shotIndex,
        adjustPrompt,
        nowIso,
        Boolean(options?.retryAllFailed),
      );
      const [row] = await db
        .update(workflowAppRuns)
        .set(
          asUpdate(workflowAppRuns, {
            status: 'running',
            currentStep: 'shots',
            input: nextInput,
            state: nextState,
            errorMessage: null,
            leaseOwner: null,
            leaseUntil: null,
            updatedAtMs: Date.now(),
            updatedAt: sql`now()`,
          }),
        )
        .where(
          and(
            eq(workflowAppRuns.workspaceId, owner.workspaceId),
            eq(workflowAppRuns.appSlug, appSlug),
            eq(workflowAppRuns.runId, runId),
          ),
        )
        .returning();
      return row ? toRunRecord(row) : null;
    },

    async retryStitch(owner, appSlug, runId) {
      const existing = await this.getRun(owner, appSlug, runId);
      if (!existing) return null;
      if (existing.status === 'cancelled') {
        throw new CloudError('VERSION_CONFLICT', `Cannot retry stitch on cancelled run ${runId}`, { status: 409 });
      }
      const nextState = buildRetryStitchState(existing);
      const [row] = await db
        .update(workflowAppRuns)
        .set(
          asUpdate(workflowAppRuns, {
            status: 'running',
            currentStep: 'stitch',
            state: nextState,
            errorMessage: null,
            leaseOwner: null,
            leaseUntil: null,
            updatedAtMs: Date.now(),
            updatedAt: sql`now()`,
          }),
        )
        .where(
          and(
            eq(workflowAppRuns.workspaceId, owner.workspaceId),
            eq(workflowAppRuns.appSlug, appSlug),
            eq(workflowAppRuns.runId, runId),
          ),
        )
        .returning();
      return row ? toRunRecord(row) : null;
    },

    async cancelRun(owner, appSlug, runId) {
      const [row] = await db
        .update(workflowAppRuns)
        .set(
          asUpdate(workflowAppRuns, {
            status: 'cancelled',
            currentStep: 'cancelled',
            leaseOwner: null,
            leaseUntil: null,
            updatedAtMs: Date.now(),
            updatedAt: sql`now()`,
          }),
        )
        .where(
          and(
            eq(workflowAppRuns.workspaceId, owner.workspaceId),
            eq(workflowAppRuns.appSlug, appSlug),
            eq(workflowAppRuns.runId, runId),
            inArray(workflowAppRuns.status, ['queued', 'running', 'awaiting_confirmation']),
          ),
        )
        .returning();
      return row ? toRunRecord(row) : null;
    },
  };
}

/**
 * In-memory `WorkflowAppsStore` implementation for deterministic unit/integration tests and local preview.
 */
export function createMemoryWorkflowAppsStore(): WorkflowAppsStore {
  const customApps = new Map<string, WorkflowAppDefinition>();
  const runRows = new Map<
    string,
    {
      run: WorkflowAppRunRecord;
      actorSnapshot: WorkflowAppActorSnapshot | null;
      leaseOwner: string | null;
      leaseUntilMs: number | null;
    }
  >();

  const keyOf = (workspaceId: string, runId: string) => `${workspaceId}:${runId}`;

  return {
    async listApps(workspaceId) {
      const visible = [...customApps.values()].filter(
        (app) => app.workspaceId === workspaceId || (app.published && app.visibility === 'public'),
      );
      return [...BUILTIN_WORKFLOW_APPS, ...visible];
    },

    async getApp(slug, workspaceId) {
      const builtIn = findBuiltInWorkflowApp(slug);
      if (builtIn) return builtIn;
      const app = customApps.get(slug);
      if (!app) return null;
      if (app.visibility === 'workspace' && app.workspaceId !== workspaceId) return null;
      return app;
    },

    async createApp(owner, input) {
      const slug = resolveSlugForCreate(input);
      const name = input.name.trim().slice(0, WORKFLOW_APP_LIMITS.maxTitleChars);
      if (!name) {
        throw new CloudError('INVALID_ARGUMENT', 'Workflow app name is required', { status: 400 });
      }
      if (customApps.has(slug)) {
        throw new CloudError('VERSION_CONFLICT', `Workflow app slug "${slug}" already exists`, { status: 409 });
      }
      const nowIso = new Date().toISOString();
      const created: WorkflowAppDefinition = {
        slug,
        name,
        headline: (input.headline?.trim() || name).slice(0, 300),
        subtitle: (input.subtitle?.trim() || '').slice(0, 1000),
        category: (input.category?.trim() || 'Custom App').slice(0, 80),
        uiMode: input.uiMode ?? (input.designShareSlug ? 'design_share' : 'schema_form'),
        orchestratorKind: input.orchestratorKind ?? 'atomic_chain',
        designShareSlug: input.designShareSlug?.trim() || null,
        visibility: input.visibility ?? 'unlisted_link',
        published: true,
        builtIn: false,
        workspaceId: owner.workspaceId,
        createdByUserId: owner.userId,
        config: input.config ?? {},
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      customApps.set(slug, created);
      return created;
    },

    async createRuns(owner, runs) {
      const nowMs = Date.now();
      const created: WorkflowAppRunRecord[] = [];
      for (let idx = 0; idx < runs.length; idx += 1) {
        const item = runs[idx];
        const runId = item.runId ?? `run_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
        const iso = new Date(nowMs + idx).toISOString();
        const record: WorkflowAppRunRecord = {
          runId,
          batchId: item.batchId,
          appSlug: item.appSlug,
          workspaceId: owner.workspaceId,
          userId: owner.userId,
          title: item.title.trim().slice(0, WORKFLOW_APP_LIMITS.maxTitleChars) || `Run ${idx + 1}`,
          mode: item.mode,
          status: 'queued',
          currentStep: 'queued',
          input: item.input,
          state: item.state,
          errorMessage: null,
          creditsCharged: 0,
          createdAtMs: nowMs + idx,
          updatedAtMs: nowMs + idx,
          createdAt: iso,
          updatedAt: iso,
        };
        runRows.set(keyOf(owner.workspaceId, runId), {
          run: record,
          actorSnapshot: item.actorSnapshot,
          leaseOwner: null,
          leaseUntilMs: null,
        });
        created.push(record);
      }
      return created;
    },

    async listRuns(owner, appSlug, options = {}) {
      const bounded = Math.max(1, Math.min(options.limit ?? 50, WORKFLOW_APP_LIMITS.maxRunsListed));
      const scope = options.scope ?? 'team';
      return [...runRows.values()]
        .map((entry) => entry.run)
        .filter(
          (run) =>
            run.workspaceId === owner.workspaceId &&
            run.appSlug === appSlug &&
            (scope === 'team' || run.userId === owner.userId),
        )
        .sort((a, b) => b.createdAtMs - a.createdAtMs)
        .slice(0, bounded);
    },

    async getRun(owner, appSlug, runId) {
      const entry = runRows.get(keyOf(owner.workspaceId, runId));
      if (!entry || entry.run.appSlug !== appSlug) return null;
      return entry.run;
    },

    async getRunWithActor(workspaceId, runId) {
      const entry = runRows.get(keyOf(workspaceId, runId));
      if (!entry) return null;
      return { run: entry.run, actorSnapshot: entry.actorSnapshot };
    },

    async claimNextRunnableRun(workerId, leaseMs = 60_000, options) {
      const nowMs = Date.now();
      const onlySteps = options?.onlySteps?.filter(Boolean) ?? [];
      const excludeSteps = options?.excludeSteps?.filter(Boolean) ?? [];
      const candidates = [...runRows.values()]
        .filter((entry) => {
          if (entry.run.status !== 'queued' && entry.run.status !== 'running') return false;
          if (entry.leaseUntilMs !== null && entry.leaseUntilMs > nowMs) return false;
          if (onlySteps.length > 0 && !onlySteps.includes(entry.run.currentStep)) return false;
          if (excludeSteps.length > 0 && excludeSteps.includes(entry.run.currentStep)) return false;
          return true;
        })
        .sort((a, b) => a.run.updatedAtMs - b.run.updatedAtMs);
      const target = candidates[0];
      if (!target) return null;
      target.leaseOwner = workerId;
      target.leaseUntilMs = nowMs + leaseMs;
      target.run = {
        ...target.run,
        updatedAtMs: nowMs,
        updatedAt: new Date(nowMs).toISOString(),
      };
      return { run: target.run, actorSnapshot: target.actorSnapshot };
    },

    async updateRunProgress(workspaceId, runId, patch) {
      const entry = runRows.get(keyOf(workspaceId, runId));
      if (!entry) return null;
      if (
        entry.run.status !== 'queued' &&
        entry.run.status !== 'running' &&
        entry.run.status !== 'awaiting_confirmation'
      ) {
        return null;
      }
      const nowMs = Date.now();
      entry.run = {
        ...entry.run,
        ...(patch.status !== undefined ? { status: patch.status } : {}),
        ...(patch.currentStep !== undefined ? { currentStep: patch.currentStep } : {}),
        ...(patch.state !== undefined ? { state: patch.state } : {}),
        ...(patch.errorMessage !== undefined ? { errorMessage: patch.errorMessage } : {}),
        ...(patch.creditsCharged !== undefined ? { creditsCharged: patch.creditsCharged } : {}),
        updatedAtMs: nowMs,
        updatedAt: new Date(nowMs).toISOString(),
      };
      if (patch.releaseLease) {
        entry.leaseOwner = null;
        entry.leaseUntilMs =
          typeof patch.nextPollDelayMs === 'number' && patch.nextPollDelayMs > 0
            ? nowMs + patch.nextPollDelayMs
            : null;
      }
      return entry.run;
    },

    async confirmRunCheckpoint(owner, appSlug, runId, feedback) {
      const entry = runRows.get(keyOf(owner.workspaceId, runId));
      if (!entry || entry.run.appSlug !== appSlug) return null;
      if (entry.run.status !== 'awaiting_confirmation') {
        throw new CloudError('VERSION_CONFLICT', `Run ${runId} is not awaiting confirmation (status=${entry.run.status})`, {
          status: 409,
        });
      }
      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      entry.run = {
        ...entry.run,
        status: 'running',
        currentStep: 'shots',
        state: buildConfirmedState(entry.run, feedback, nowIso),
        updatedAtMs: nowMs,
        updatedAt: nowIso,
      };
      entry.leaseOwner = null;
      entry.leaseUntilMs = null;
      return entry.run;
    },

    async confirmRunsBatch(owner, appSlug, runIds, feedback) {
      const targets = [...runRows.values()]
        .map((e) => e.run)
        .filter(
          (r) =>
            r.workspaceId === owner.workspaceId &&
            r.appSlug === appSlug &&
            r.status === 'awaiting_confirmation' &&
            (!runIds || runIds.length === 0 || runIds.includes(r.runId)),
        );
      const updated: WorkflowAppRunRecord[] = [];
      for (const r of targets) {
        const res = await this.confirmRunCheckpoint(owner, appSlug, r.runId, feedback);
        if (res) updated.push(res);
      }
      return updated;
    },

    async rerollTurnaround(owner, appSlug, runId, adjustPrompt) {
      const entry = runRows.get(keyOf(owner.workspaceId, runId));
      if (!entry || entry.run.appSlug !== appSlug) return null;
      if (entry.run.status === 'cancelled') {
        throw new CloudError('VERSION_CONFLICT', `Cannot reroll turnaround on cancelled run ${runId}`, { status: 409 });
      }
      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      entry.run = {
        ...entry.run,
        status: 'running',
        currentStep: 'turnaround',
        state: buildRerollTurnaroundState(entry.run, adjustPrompt, nowIso),
        errorMessage: null,
        updatedAtMs: nowMs,
        updatedAt: nowIso,
      };
      entry.leaseOwner = null;
      entry.leaseUntilMs = null;
      return entry.run;
    },

    async rerollShot(owner, appSlug, runId, shotIndex, adjustPrompt, options) {
      const entry = runRows.get(keyOf(owner.workspaceId, runId));
      if (!entry || entry.run.appSlug !== appSlug) return null;
      if (entry.run.status === 'cancelled') {
        throw new CloudError('VERSION_CONFLICT', `Cannot reroll shot on cancelled run ${runId}`, { status: 409 });
      }
      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      const nextVideoModel = options?.videoModel?.trim() || undefined;
      const nextInput = nextVideoModel ? { ...entry.run.input, videoModel: nextVideoModel } : entry.run.input;
      entry.run = {
        ...entry.run,
        status: 'running',
        currentStep: 'shots',
        input: nextInput,
        state: buildRerollShotState(
          entry.run,
          shotIndex,
          adjustPrompt,
          nowIso,
          Boolean(options?.retryAllFailed),
        ),
        errorMessage: null,
        updatedAtMs: nowMs,
        updatedAt: nowIso,
      };
      entry.leaseOwner = null;
      entry.leaseUntilMs = null;
      return entry.run;
    },

    async retryStitch(owner, appSlug, runId) {
      const entry = runRows.get(keyOf(owner.workspaceId, runId));
      if (!entry || entry.run.appSlug !== appSlug) return null;
      if (entry.run.status === 'cancelled') {
        throw new CloudError('VERSION_CONFLICT', `Cannot retry stitch on cancelled run ${runId}`, { status: 409 });
      }
      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      entry.run = {
        ...entry.run,
        status: 'running',
        currentStep: 'stitch',
        state: buildRetryStitchState(entry.run),
        errorMessage: null,
        updatedAtMs: nowMs,
        updatedAt: nowIso,
      };
      entry.leaseOwner = null;
      entry.leaseUntilMs = null;
      return entry.run;
    },

    async cancelRun(owner, appSlug, runId) {
      const entry = runRows.get(keyOf(owner.workspaceId, runId));
      if (!entry || entry.run.appSlug !== appSlug) return null;
      if (
        entry.run.status !== 'queued' &&
        entry.run.status !== 'running' &&
        entry.run.status !== 'awaiting_confirmation'
      ) {
        return null;
      }
      const nowMs = Date.now();
      entry.run = {
        ...entry.run,
        status: 'cancelled',
        currentStep: 'cancelled',
        updatedAtMs: nowMs,
        updatedAt: new Date(nowMs).toISOString(),
      };
      entry.leaseOwner = null;
      entry.leaseUntilMs = null;
      return entry.run;
    },
  };
}
