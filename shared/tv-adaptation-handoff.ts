/** Transport only structured TV selections through the existing per-turn handoff.
 * Cloud Pilot intentionally ignores arbitrary client-authored hidden instructions. */
type Source = { analysisId?: string; runId?: string; blobSha256?: string; list?: boolean };
type Selection =
  | { subAction: 'analyze'; blobSha256?: string }
  | { subAction: 'list' }
  | { subAction: 'get'; analysisId: string; runId?: string }
  | { subAction: 'draft_script'; analysisId: string; runId: string; suggestionId: string }
  | { subAction: 'build_workflow'; analysisId: string; runId: string; expectedDraftRevision?: number };

const PREFIX = 'tv:adapt_drama:v1 ';

export function tvAdaptationSelection(selection: Selection): string {
  return PREFIX + JSON.stringify(selection);
}

export function tvAdaptationHandoff(source?: Source): string {
  if (source?.blobSha256) return tvAdaptationSelection({ subAction: 'analyze', blobSha256: source.blobSha256 });
  if (source?.analysisId) return tvAdaptationSelection({ subAction: 'get', analysisId: source.analysisId, runId: source.runId });
  return tvAdaptationSelection({ subAction: source?.list ? 'list' : 'analyze' });
}

function parseSelection(value?: string): Selection | undefined {
  if (!value?.startsWith(PREFIX) || value.length > 1024) return;
  const id = (v: unknown): v is string => typeof v === 'string' && /^[\w-]{1,128}$/.test(v);
  try {
    const { subAction, analysisId, runId, suggestionId, expectedDraftRevision, blobSha256 } = JSON.parse(value.slice(PREFIX.length));
    if (subAction === 'list') return { subAction };
    if (subAction === 'analyze') {
      if (blobSha256 === undefined) return { subAction };
      if (typeof blobSha256 === 'string' && /^[a-f0-9]{64}$/.test(blobSha256)) return { subAction, blobSha256 };
      return;
    }
    if (!id(analysisId)) return;
    if (subAction === 'get' && (runId === undefined || id(runId))) return { subAction, analysisId, runId };
    if (!id(runId)) return;
    if (subAction === 'draft_script' && id(suggestionId)) return { subAction, analysisId, runId, suggestionId };
    if (subAction === 'build_workflow' && (expectedDraftRevision === undefined ||
        (Number.isSafeInteger(expectedDraftRevision) && expectedDraftRevision > 0))) {
      return { subAction, analysisId, runId, expectedDraftRevision };
    }
  } catch {
    return;
  }
}

export function tvAdaptationGuidance(value?: string): string | undefined {
  const params = parseSelection(value);
  if (!params) return;
  const task = {
    analyze: 'Use exactly one source. Prefer the supplied blobSha256, otherwise pass the user’s link as videoUrl, attachment as uploadId or story as storyText. If unavailable request a video upload. Show the actual breakdown and relationships in chat, then stop for direction selection.',
    list: 'Show saved adaptations in this workspace and let the user select one. Do not start analysis.',
    get: 'Resume this version. Present an existing TV canvas if available, otherwise show the current breakdown or script.',
    draft_script: 'Show this script for review. Stop before building the canvas or producing media.',
    build_workflow: 'Use the reviewed revision. If stale show the current draft for review. Present the returned TV projectId and canvasId. Request a stage_produce dryRun quote only. Do not execute production.',
  }[params.subAction];
  return [
    'Use opendesign_studio_action with studio=tv, action=adapt_drama and params=' + JSON.stringify(params) + '.',
    task,
    'Poll queued jobs via status with jobId, analysisId, runId and waitMs=10000. Never resubmit a pending job.',
  ].join(' ');
}
