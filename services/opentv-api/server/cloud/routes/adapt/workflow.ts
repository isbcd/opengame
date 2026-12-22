import { dialogueSections, dialogueText, prepareSceneDialogue, sceneSound } from '../../../../../../packages/opentv-shared/scene-dialogue.ts';
import { Denied } from '../../pilot/access.ts';
import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import type { WorkspaceActor } from '../../../../../../packages/opentv-shared/cloud-contracts.ts';
import { planSteps } from '../../workers/gen/plan.ts';
import { createProject } from '../projects/templates.ts';
import { save, type Document, type Draft } from './store.ts';

// Model profiles quote whole seconds. Keep the draft intact and never shorten an action at a half-second cut.
export function shootingShots(shots: NonNullable<Draft['shots']>) {
  return shots.map(shot => {
    const seconds = shot.durationSec;
    const take = !seconds || Number.isInteger(seconds) ? shot : {
      ...shot, requestedDurationSec: seconds, durationSec: Math.ceil(seconds),
    };
    if (!take.lines) return take;
    if (!take.durationSec) throw new Denied(400, 'INVALID_DIALOGUE_TIMING');
    const dialogue = take.dialogue ?? dialogueText(take.lines);
    const result = prepareSceneDialogue(dialogue, take.lines, take.durationSec, dialogueSections(take));
    if (!result.ok) throw new Denied(400, 'INVALID_DIALOGUE_TIMING');
    return { ...take, lines: result.lines, dialogue: dialogueText(result.lines) };
  });
}

// A reaction can span several beats after the action that established a prop or position.
// Keep the end of the last sub-shot in order, without its old clock or camera setup.
function endingContext(motion = '') {
  const limit = 180;
  const last = motion.split(/^全段第\d+–\d+秒（以下动作从本小节0秒算起）：/mu).at(-1) ?? '';
  const timed = last.split(/(?:^|(?<=[。！？；;.!?\n]))\s*(?:第\s*)?\d+(?:\.\d+)?(?:\s*(?:秒|s))?\s*[-–—~～到至]\s*\d+(?:\.\d+)?\s*(?:秒|s)\s*[：:，,]/iu);
  const beats = timed.length > 1 ? timed.slice(1) : last.split(/[。\n]|(?<=[.!?])\s+/u);
  const recent = beats.map(b => b.trim().replace(/[。.]$/u, '')).filter(Boolean).slice(-4);
  // Drop complete earlier beats before truncating an oversized last cue.
  while (recent.length > 1 && recent.join('。').length > limit) recent.shift();
  const tail = recent.join('。').replace(/(?:第\s*)?\d{1,3}(?:\.\d+)?秒(?:起|时)(?=开口|发话|说话|接话|发言)/gu, '');
  return [...tail].slice(-limit).join('');
}

export function takePrompt(shots: NonNullable<Draft['shots']>, index: number, actors: Draft['characters']) {
  const take = shots[index], prev = shots[index - 1];
  const link = prev && take.sceneId && take.sceneId === prev.sceneId && !take.timeJump &&
    (take.handoff === 'continue' || take.handoff === 'reverse');
  const tail = link && endingContext(prev.motionPrompt);
  const handoff = link && [
    take.handoff === 'reverse' ? '同一时刻反打，重新构图，保持视线方向' : '同机位接住动作的速度和方向',
    tail && '上一段已经发生（勿重演）：' + tail, '从切点后的动作开始，保持最后的站位、朝向、持物和物品落点，未拍到的交接或移动不能跳过',
  ].filter(Boolean).join('。');
  const voices = (actors ?? []).flatMap(c => typeof c.name === 'string' ? [{
    name: c.name, visualPrompt: typeof c.visualPrompt === 'string' ? c.visualPrompt : undefined,
    voiceStyle: typeof c.voiceStyle === 'string' ? c.voiceStyle : '',
  }] : []);
  const sound = take.lines ? sceneSound(take.lines, voices, { includeSolo: true })
    .replace('普通话对白时间表', '原文语言对白时间表') : take.dialogue;
  return [handoff, take.visualPrompt, take.camera, take.motionPrompt, sound, !take.lines && take.title]
    .filter(Boolean).join('\n');
}

export async function build(tx: PoolClient, actor: WorkspaceActor, doc: Document, run: string,
  draft: Draft, videoModel?: string) {
  const { workspaceId: ws, memberId } = actor;
  const adaptedTitle = draft.adaptedTitle ?? doc.analysis.sourceTitle;
  const model = draft.videoModelMode === 'auto' && draft.recommendedVideoModel
    ? draft.recommendedVideoModel : videoModel || draft.recommendedVideoModel || 'auto';
  const shots = shootingShots(draft.shots ?? []);
  const nodes = shots.map((shot, i) => ({
    id: 'shot-' + (i + 1), type: 'video' as const, position: { x: 360 * i, y: 0 },
    data: {
      nodeType: 'video' as const, label: shot.title ?? String(shot.index), status: 'idle' as const,
      model, prompt: takePrompt(shots, i, draft.characters),
      durationSec: shot.durationSec, aspectRatio: draft.aspectRatio ?? doc.analysis.aspectRatio,
    },
  }));
  const edges = nodes.slice(1).map((node, i) => ({ id: 'cut-' + i, source: nodes[i].id, target: node.id }));
  const graph = { nodes, edges };
  planSteps(graph);
  const project = await createProject(tx, ws, memberId, adaptedTitle, actor.workspaceType);
  const canvasId = randomUUID();
  await tx.query('INSERT INTO tv_canvases(workspace_id,project_id,canvas_id,graph) VALUES ($1,$2,$3,$4)',
    [ws, project.id, canvasId, graph]);
  // Retain the reference video and selected character sheets independently
  // of later changes to the workspace library.
  const cast = (draft.characters ?? []).map(c => c.libraryItemId).filter(Boolean);
  await tx.query(`INSERT INTO tv_project_assets(workspace_id,project_id,asset_id,blob_sha256)
    SELECT workspace_id,$2,'reference',blob_sha256 FROM tv_adapt_sources
      WHERE workspace_id=$1 AND source_id=$3 AND blob_sha256 IS NOT NULL
    UNION ALL SELECT workspace_id,$2,material_id,blob_sha256 FROM tv_materials
      WHERE workspace_id=$1 AND material_id=ANY($4) AND material_id LIKE 'cast-%'`, [ws, project.id, doc.analysis.id, cast]);
  await tx.query(`UPDATE tv_adapt_runs SET project_id=$4,status='ready'
    WHERE workspace_id=$1 AND source_id=$2 AND run_id=$3`, [ws, doc.analysis.id, run, project.id]);
  const workflow = { ...draft, shots, runId: run, projectId: project.id, canvasId, adaptedTitle,
    videoModel: model, nodeCount: nodes.length, edgeCount: edges.length };
  doc.runs[run] = { draft, workflow };
  await save(tx, ws, doc);
  return workflow;
}
