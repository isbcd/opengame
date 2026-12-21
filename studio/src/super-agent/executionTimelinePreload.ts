import { ensureActiveLocaleNamespaces } from '../i18n/messages';
import { warmModule } from '../utils/chunkLoadRecovery';

let pendingTimelineModule: Promise<typeof import('./ExecutionTimeline')> | null = null;

function loadExecutionTimelineModule(): Promise<typeof import('./ExecutionTimeline')> {
  const localePromise = warmModule(() => ensureActiveLocaleNamespaces(['assets']));
  if (!pendingTimelineModule) {
    pendingTimelineModule = import('./ExecutionTimeline').catch(error => {
      pendingTimelineModule = null;
      throw error;
    });
  }
  return Promise.all([pendingTimelineModule, localePromise]).then(([module]) => module);
}

export function loadExecutionTimelineComponent() {
  return loadExecutionTimelineModule().then(module => ({ default: module.ExecutionTimeline }));
}

export function loadApprovalCardComponent() {
  return loadExecutionTimelineModule().then(module => ({ default: module.ApprovalCard }));
}

export function preloadExecutionTimeline(): void {
  void warmModule(loadExecutionTimelineModule);
}
