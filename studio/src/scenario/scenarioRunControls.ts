import type { ScenarioBundleReceipt, ScenarioRun, ScenarioRunSummary, StepIteration } from '../../../shared/scenario-runs';
import type { ScenarioLifecycleStatus } from '../../../shared/scenario-delivery';
import type { PoolExportOptions } from './AssetPoolPanel';
import type { ScenarioStudioExportState } from './adsStudioViewHelpers';

export type ScenarioRunControls = {
  onCopyAgentPrompt(customPrompt?: string): Promise<boolean>;
  onRunInSuperAgent?(idea?: string): Promise<{ chatId: string; runId: string | null } | null>;
  onOpenAgentChat?(chatId: string): void;
  onExportBundle(options?: PoolExportOptions): Promise<ScenarioBundleReceipt | null>;
  onDownloadBundle?(): Promise<void>; exportState?: ScenarioStudioExportState | null; exportingBundle: boolean;
  agentUnavailableReason?: string | null; onCreateProductDraft?(brief: Record<string, string>): Promise<ScenarioRun>;
  onSwitchToManual?: () => void; onOpenStepInManual?: (stepId: string) => void;
  onRetryStep?(stepId: string, iteration: StepIteration | null): Promise<void>;
  outputsFocusSignal?: number;
  onProgressSync?(next: { runId: string; lifecycle: ScenarioLifecycleStatus; hasActivity: boolean } | null): void;
  runs?: ScenarioRunSummary[]; runsLoading?: boolean; onLoadRuns?(): void; onSelectRun?(runId: string): void;
  onNewRun?(): void; onOpenRunHistory?(): void; onOpenHub?(): void; onOpenMcp(example?: string): void;
};
