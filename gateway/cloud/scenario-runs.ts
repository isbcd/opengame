/**
 * Cloud scenario / OpenAds workflow store access as conversation code sees it.
 *
 * Cloud scenario runs live in PostgreSQL (`createPgScenarioStores`), not on local disk. The cloud
 * bridge registers one `CloudScenarioAccess` per workspace store directory so Pilot turns can read
 * an attached workflow run before sending the turn and write verified turn outputs back afterward.
 * Without a registration (local desktop mode) nothing is looked up here.
 */
import type { DesignProjects } from '../../design-projects.ts';
import type { AssetVersion, LibraryAsset } from '../../shared/asset-library.ts';
import { isUuid } from '../../shared/project-validation.ts';
import type { ScenarioRun } from '../../shared/scenario-runs.ts';
import { findScenario, type ScenarioDefinition } from '../../shared/scenarios.ts';
import type { SuperAgentChat, SuperAgentResourceAttachment } from '../../shared/super-agent.ts';
import type { ScenarioRecordStore } from '../../src/contracts/scenario-store.ts';
import { ScenarioRuns } from '../scenario-runs.ts';
import { motionProjectLookupFor } from './motion-projects.ts';
import { writeBackPilotWorkflowTurn } from './pilot/workflow-writeback.ts';
import { gameShelf } from './shelf/client.ts';
import { libraryAccessFor, type ShelfIndexReceipt } from './shelf/library-index.ts';
import { chatOutputsShelfProject, indexChatOutputs, OUTPUTS_MOUNT } from './shelf/outputs.ts';

export type ResolvedCloudScenarioAsset = {
  asset: LibraryAsset;
  version: AssetVersion;
};

export type CloudScenarioAccess = {
  records: ScenarioRecordStore;
  designStudioEnabled: boolean;
  publicOrigin: string;
  resolveAsset?: (ref: { assetId: string; versionId?: string }) => Promise<ResolvedCloudScenarioAsset | null>;
};

const registered = new Map<string, CloudScenarioAccess>();

export function setScenarioAccess(directory: string, access: CloudScenarioAccess | undefined): void {
  if (access) registered.set(directory, access);
  else registered.delete(directory);
}

function scenarioAccessFor(directory: string): CloudScenarioAccess | undefined {
  return registered.get(directory);
}

export function validateWorkflowAttachments(attachments: readonly SuperAgentResourceAttachment[] | undefined): void {
  for (const attachment of attachments ?? []) {
    if (attachment.runId !== undefined && (attachment.kind !== 'workflow' || !isUuid(attachment.runId))) {
      throw new Error('Invalid saved workflow run association');
    }
  }
}

export function createCloudWorkflowRunLookup(
  directory: string,
): ((scenarioId: string, runId: string) => Promise<{
  scenario: ScenarioDefinition;
  run: ScenarioRun;
  designStudioEnabled: boolean;
  locale?: string;
} | null>) | undefined {
  if (!scenarioAccessFor(directory)) return undefined;
  return async (scenarioId: string, runId: string) => {
    const access = scenarioAccessFor(directory);
    const scenario = findScenario(scenarioId);
    if (!access || !scenario) return null;
    const runs = new ScenarioRuns(directory, undefined, undefined, access.records);
    try {
      const { run } = await runs.get(runId);
      if (run.scenarioId !== scenarioId) return null;
      return {
        scenario,
        run,
        designStudioEnabled: access.designStudioEnabled,
        ...(run.locale ? { locale: run.locale } : {}),
      };
    } catch {
      // fail-open: missing or inaccessible run returns null so attachment preparation emits workflowNotFound.
      return null;
    }
  };
}

export async function indexAndWriteBackPilotTurnOutputs(params: {
  directory: string;
  chat: SuperAgentChat;
  deleted?: boolean;
  hasPilotStop?: boolean;
  cancelledOutputs?: Promise<void>;
  setCancelledOutputs: (next: Promise<void> | undefined) => void;
  turnStartedAt: number;
  turnUserMessageId?: string;
  turnArtifactIds?: ReadonlySet<string>;
  pilotRequestId?: string;
  outcome: { state: 'idle' | 'failed' | 'cancelled' | 'stopped'; revisions?: Record<string, string> };
  designProjects?: Pick<DesignProjects, 'get'>;
  skipWriteback?: boolean;
}): Promise<void> {
  const projectId = chatOutputsShelfProject(params.chat);
  const library = libraryAccessFor(params.directory);
  const shelf = gameShelf();
  let receipts: ShelfIndexReceipt[] = [];
  if (projectId && library && shelf) {
    const committed = params.outcome.state === 'idle' ? params.outcome.revisions?.[projectId] : undefined;
    const writable = params.chat.remote?.session?.mounts?.some(mount =>
      mount.projectId === OUTPUTS_MOUNT && mount.shelfProjectId === projectId && mount.access === 'rw');
    const canIndex = params.outcome.state === 'idle' ? Boolean(committed) : Boolean(writable);
    if (canIndex) {
      const cancelled = params.outcome.state === 'cancelled' || (params.outcome.state === 'stopped' && Boolean(params.hasPilotStop));
      try {
        if (cancelled) {
          if (!params.deleted) {
            const pending = params.cancelledOutputs ?? library.queueCancelledOutputs(projectId);
            params.setCancelledOutputs(pending);
            await pending;
          }
        } else {
          receipts = await indexChatOutputs(shelf, projectId, library.index, committed);
        }
      } catch (error) {
        if (cancelled) params.setCancelledOutputs(undefined);
        console.warn('[super-agent] Could not add the conversation outputs to the library', {
          chatId: params.chat.id,
          error: (error as Error)?.message,
        });
      }
    }
  }
  if (!params.skipWriteback) {
    await runCloudPilotWorkflowWriteback({
      directory: params.directory,
      chat: params.chat,
      turnStartedAt: params.turnStartedAt,
      turnUserMessageId: params.turnUserMessageId,
      turnArtifactIds: params.turnArtifactIds,
      pilotRequestId: params.pilotRequestId,
      outcome: params.outcome,
      indexedReceipts: receipts,
      designProjects: params.designProjects,
    });
  }
}

async function runCloudPilotWorkflowWriteback(params: {
  directory: string;
  chat: SuperAgentChat;
  turnStartedAt: number;
  turnUserMessageId?: string;
  turnArtifactIds?: ReadonlySet<string>;
  pilotRequestId?: string;
  outcome: { state: 'idle' | 'failed' | 'cancelled' | 'stopped'; revisions?: Record<string, string> };
  indexedReceipts: readonly ShelfIndexReceipt[];
  designProjects?: Pick<DesignProjects, 'get'>;
}): Promise<void> {
  const scenarioAccess = scenarioAccessFor(params.directory);
  if (!scenarioAccess) return;
  const outputsProjectId = chatOutputsShelfProject(params.chat);
  const outputsCommittedRevision = params.outcome.state === 'idle' && outputsProjectId
    ? params.outcome.revisions?.[outputsProjectId]
    : undefined;
  try {
    await writeBackPilotWorkflowTurn({
      chat: params.chat,
      directory: params.directory,
      turnStartedAt: params.turnStartedAt,
      turnUserMessageId: params.turnUserMessageId,
      turnArtifactIds: params.turnArtifactIds,
      pilotRequestId: params.pilotRequestId,
      outcomeState: params.outcome.state,
      indexedReceipts: params.indexedReceipts,
      outputsProjectId,
      outputsCommittedRevision,
      libraryAccess: libraryAccessFor(params.directory),
      scenarioAccess,
      designProjects: params.designProjects,
      motionLookup: motionProjectLookupFor(params.directory),
      log: (message, detail) => console.warn(`[super-agent] ${message}`, detail ?? {}),
    });
  } catch (error) {
    console.warn('[super-agent] Could not write Pilot outputs back to workflow run', {
      chatId: params.chat.id,
      error: (error as Error)?.message,
    });
  }
}
