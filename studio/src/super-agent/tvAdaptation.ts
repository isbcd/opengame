import { normalizeOpenMotionToolName, type SuperAgentMessage } from '../../../shared/super-agent';

type Row = Record<string, unknown>;
const record = (value: unknown): Row | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Row : undefined;
const rows = (value: unknown): Row[] => Array.isArray(value) ? value.map(record).filter((row): row is Row => Boolean(row)) : [];
const text = (value: unknown) => typeof value === 'string' ? value.trim() : '';
const id = (value: unknown) => /^[\w-]{1,128}$/.test(text(value)) ? text(value) : '';

type Phase = 'analysis' | 'draft';
type Reference = { analysisId: string; runId: string; phase: Phase; revision?: number };
type Failure = 'upload' | 'failed' | 'cancelled';

function failure(data: Row): Failure {
  if (data.status === 'cancelled') return 'cancelled';
  const code = text(data.errorCode ?? record(data.error)?.code);
  return /^VIDEO_(RESTRICTED|LOGIN_REQUIRED|GONE|RATE_LIMITED|NETWORK_ERROR|UNSUPPORTED|FORMAT_UNAVAILABLE)$/.test(code)
    ? 'upload' : 'failed';
}

/** Only use sourced edges and known endpoints. Never invent connections from cast order. */
function story(data: Row, ref: Reference) {
  const draft = ref.phase === 'draft';
  const source = record(draft ? data.draft : data.analysis);
  if (!source) return;
  if (draft) {
    if (source.analysisId !== ref.analysisId || source.runId !== ref.runId ||
        (ref.revision !== undefined && source.revision !== ref.revision)) return;
  } else if (source.id !== ref.analysisId) return;
  const cast = rows(source.characters).map(c => ({ id: text(c.id), name: text(c.name), role: text(c.archetype || c.role) }))
    .filter(c => c.id && c.name);
  const names = new Map(cast.map(c => [c.id, c.name]));
  const edges = draft ? [] : rows(source.relationships).flatMap(edge => {
    const from = names.get(text(edge.from));
    const to = names.get(text(edge.to));
    const label = text(edge.label) || text(edge.relation);
    return from && to && from !== to && label ? [{ from, to, label, tension: text(edge.tension) }] : [];
  });
  const scenes = rows(draft ? source.shots : source.beats).map(scene => {
    const lines = rows(scene.lines).map(line => [text(line.speakerName), text(line.text)].filter(Boolean).join(' · '));
    const action = [text(scene.visibleAction), text(scene.reaction)].filter(Boolean).join(' ');
    return {
      title: text(draft ? scene.title : scene.timeRange),
      description: draft ? lines.join(' ') || text(scene.dialogue) || text(scene.motionPrompt) : text(scene.summary) || action,
    };
  }).filter(scene => scene.title || scene.description);
  const directions = draft ? [] : rows(source.suggestions).flatMap((item, i) => {
    const title = text(item.title);
    const suggestionId = id(item.id);
    return title && suggestionId ? [{ number: i + 1, suggestionId, title, pitch: text(item.hookPitch) }] : [];
  });
  const logline = text(source.logline);
  if (draft ? !scenes.length : !logline && !cast.length && !scenes.length && !directions.length) return;
  const revision = typeof source.revision === 'number' && Number.isSafeInteger(source.revision) ? source.revision : undefined;
  return { title: text(draft ? source.adaptedTitle : source.sourceTitle), logline, cast, edges, scenes, directions, revision };
}

type Story = NonNullable<ReturnType<typeof story>>;
export type TvAdaptation = Reference & { story?: Story; jobId?: string; failure?: Failure };

// Gateway previews cut off inside the first large object. Parse the ordered scalar
// envelope only, so a nested model-generated field cannot impersonate a tool result.
function preview(raw: string): Row | undefined {
  if (!raw.includes('"adapt_drama"')) return;
  try {
    if (raw.endsWith('…')) {
      const boundary = raw.search(/,\s*"\w+"\s*:\s*[\[{]/);
      if (boundary < 0) return;
      return record(JSON.parse(raw.slice(0, boundary) + '}'));
    }
    return record(JSON.parse(raw));
  } catch {
    return;
  }
}

function phaseForJob(kind: unknown): Phase | undefined {
  if (kind === 'adapt_draft_script' || kind === 'adapt_replan') return 'draft';
  if (kind === 'adapt_analyze' || kind === 'adapt_regenerate_suggestions') return 'analysis';
}

export function extractTurnTvAdaptations(messages: readonly SuperAgentMessage[]): TvAdaptation[] {
  const cards = new Map<string, TvAdaptation>();
  for (const { toolEvent: event } of messages) {
    if (!event || !['completed', 'failed'].includes(event.status) ||
        !['opendesign_studio_action', 'adapt_drama'].includes(normalizeOpenMotionToolName(event.tool))) continue;
    const data = preview(event.outputPreview?.trim() ?? '');
    if (data?.studio !== 'tv' || data.action !== 'adapt_drama') continue;
    const analysisId = id(data.analysisId);
    const runId = id(data.runId);
    if (!analysisId || !runId) continue;
    const scope = analysisId + '/' + runId;
    if (data.phase === 'workflow' || data.subAction === 'build_workflow') {
      cards.delete(scope);
      continue;
    }
    const phase = data.phase ?? phaseForJob(data.kind) ?? phaseForJob('adapt_' + text(data.subAction));
    if (phase !== 'analysis' && phase !== 'draft') continue;
    const revision = typeof data.revision === 'number' && Number.isSafeInteger(data.revision) ? data.revision : undefined;
    const ref = { analysisId, runId, phase, revision } satisfies Reference;
    if (event.status === 'failed' || data.status === 'failed' || data.status === 'cancelled') {
      cards.set(scope, { ...ref, failure: failure(data) });
    } else if (data.status === 'queued' || data.status === 'running') {
      if (id(data.jobId)) cards.set(scope, { ...ref, jobId: id(data.jobId) });
    } else if (data.status === 'succeeded') {
      const result = story(data, ref);
      if (result || data.phase === phase) cards.set(scope, { ...ref, story: result });
    }
  }
  return [...cards.values()];
}

/** A paused agent may leave a queued job. Only read status, never replay submissions. */
export async function readTvAdaptation(
  ref: Reference, jobId: string | undefined, workspaceId: string, signal: AbortSignal,
): Promise<{ story: Story } | { failure: Failure } | 'pending'> {
  const read = async (path: string) => {
    const response = await fetch('/api/opentv/' + path, {
      method: 'GET', credentials: 'include', signal, cache: 'no-store', headers: { 'x-od-workspace-id': workspaceId },
    });
    if (!response.ok) throw new Error('Adaptation read failed');
    const data = record(await response.json());
    if (!data) throw new Error('Invalid adaptation response');
    return data;
  };
  if (jobId) {
    const job = await read('generation/jobs/' + encodeURIComponent(jobId));
    if (job.id !== jobId || job.projectId !== 'adapt-studio' || phaseForJob(job.nodeId) !== ref.phase) {
      throw new Error('Mismatched adaptation job');
    }
    if (['queued', 'running', 'submitting', 'cancelling'].includes(text(job.status))) return 'pending';
    if (job.status !== 'succeeded') return { failure: failure(job) };
  }
  const session = await read('remake/adapt/' + encodeURIComponent(ref.analysisId) + '?runId=' + encodeURIComponent(ref.runId));
  const result = story(session, ref);
  if (!result || record(session.analysis)?.id !== ref.analysisId || session.activeRunId !== ref.runId) {
    throw new Error('Mismatched adaptation session');
  }
  return { story: result };
}
