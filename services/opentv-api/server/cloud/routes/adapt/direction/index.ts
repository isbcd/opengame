import { z } from 'zod';
import { MAX_EPISODE_SEC } from '../../../../../../../packages/opentv-shared/adapt-timing.ts';
import { continuousTakes, parseScenes, scenePrompt, sceneRepair } from './scene-plan.ts';
import { directWithTools, inlineDraft, type DirectorRequest } from './director.ts';
import { reviewScript } from './script-review.ts';
import type { videoOptions } from '../shots.ts';

type Options = ReturnType<typeof videoOptions>;
type Ask = (phase: 'write' | 'repair' | 'review', system: string, user: string) => Promise<Record<string, unknown>>;
const text = (value: unknown) => typeof value === 'string' ? value : '';
const contextSchema = z.object({
  analysis: z.looseObject({ suggestions: z.array(z.looseObject({ id: z.string() })).default([]) }),
  storyText: z.string().nullish(), draft: z.unknown().optional(),
});

export function chooseProfile(options: Options, ratio: string, fixed?: string) {
  const available = options.filter(o => o.ratios.includes(ratio) && o.durations.some(s => Number.isInteger(s) && s > 0 && s <= MAX_EPISODE_SEC));
  const id = fixed?.replace(/^opendesign:/, '').replace(/^(alibaba|bytedance)\/([^/]+)\/.*$/, '$2');
  const selected = fixed ? available.find(o => o.model === fixed || o.model === id)
    : available.find(o => o.model === 'wan3.0-video-prime') ?? available.find(o => o.model === 'wan-2.7')
      ?? available.find(o => o.audio) ?? available[0];
  if (!selected) throw new Error('Video model unavailable for selected aspect ratio');
  const supported = [...new Set(selected.durations.filter(s => Number.isInteger(s) && s > 0 && s <= MAX_EPISODE_SEC))].sort((a,b) => a-b);
  const typical = supported.filter(s => s <= 24);
  return { model: selected.model, times: typical.length ? typical : supported };
}

export async function directDraft(context: object, input: Record<string, unknown>, options: Options,
  writer: string, replan: boolean, ask: Ask, director?: DirectorRequest) {
  const { analysis, storyText, draft } = contextSchema.parse(context);
  const { suggestions, ...source } = analysis;
  const selected = input.useCustomOnly ? undefined : suggestions.find(s => s.id === input.suggestionId);
  const ratio = text(input.aspectRatio) || text(analysis.aspectRatio) || '9:16';
  const fixed = input.videoModelMode === 'fixed' ? text(input.videoModel) : undefined;
  const { model, times } = chooseProfile(options, ratio, fixed);
  const count = typeof input.shotCount === 'number' ? input.shotCount : undefined;
  const visualStyle = text(input.targetStyle) || text(selected?.visualStyle);
  const direction = { selected, customDirection: input.customDirection, visualStyle, aspectRatio: ratio, shotCount: count };
  const user = JSON.stringify({ direction, referenceAnalysis: source, storyText,
    productionBudget: { allowedTakeSeconds: times, maxTotalSeconds: MAX_EPISODE_SEC }, ...(replan && { draft: input.draft ?? draft }) });
  const system = [
    scenePrompt(times, ratio, replan ? 'replan' : 'draft'),
    '所选方向和用户指定风格优先。保持同一场戏的外貌、位置、持物和动作连续。以自然对白、真实反应和具体选择推动故事，短故事演完就收。',
    '按日常对话速度试读。先安排台词和对手当下的反应，能边说边做就同时发生。不要为等切镜把称呼和回答断成两句。沉默只留给观众正在看到的新信息。收尾反应一落即切，不要重复转身、擦桌、凝视等动作拖时。',
    '单场单反转的小故事通常 20–35 秒即可完整讲清，情节复杂或用户明确要求再延长。核对每个动作用时是否符合常识，去掉没必要的空等。',
    '对每个引发误会的反常行为，核对观众能否知道当事人为何这么做、为何偏偏是现在。保留能解释这个选择的事实，少一句重复表态也不要丢掉原因。刻意留给下集的悬念除外。',
    '把所有画内小字遮住，把标题、梗概和人物简介拿掉，观众仍须从可见行为和自然对话中明白谁改变了决定、被什么打动。关键事实让当事人说给对方听或用行动证实，别靠念人名、展示刻字或旁白解释。道具只留必要的，交接写明谁递、谁接。',
    '每个演员固定发型、年龄、上衣颜色和一个易辨认特征。连续切镜前的最后一个节拍和下一镜的第一帧，核对手中物品、地面物品、身体姿势和相对位置。交接、开合、拾起要拍完再切，不在两段之间省略移动。换机位也要保持同一瞬间。',
    ...(count ? ['合并同号后必须正好有 ' + count + ' 个拍摄组。'] : []),
    ...(replan ? ['保留用户已编辑的剧情、角色编号、台词与顺序，仅重新安排时长、动作和镜头。'] : []),
  ].join('\n');
  const check = (data: unknown, repair: boolean) => {
    const result = parseScenes(data, times, { alignTiming: repair });
    if (result.value && count && result.value.shots.length !== count) return { error: '拍摄组数量应为' + count };
    return result;
  };
  const prepare = (data: Record<string, unknown>) => replan ? data : inlineDraft(data);
  let raw = prepare(await ask('write', system, user));
  let plan = check(raw, false);
  if (!plan.value) {
    const repair = sceneRepair(plan.error!, times);
    raw = prepare(await ask('repair', system + '\n' + repair, user + '\n初稿\n' + JSON.stringify(raw)));
    plan = check(raw, true);
  }
  if (!plan.value) throw new Error('Invalid shooting plan: ' + plan.error);
  // Creative changes are allowed only before the user's first edit. Both
  // paths finish with the same independent review and validation.
  const directed = director && !replan && raw.screenplay === 'inline'
    ? await directWithTools(raw, plan.value, direction, data => check(data, true), director)
    : undefined;
  const chosen = directed?.plan ?? plan.value;
  const { adaptedTitle, logline } = chosen;
  const characters = chosen.characters.map(({ id, name, role, description, visualPrompt, voiceStyle }) =>
    ({ id, name, role: text(role), description: text(description), visualPrompt, voiceStyle: text(voiceStyle) }));
  const scenes = chosen.scenes.map(({ id, name, description, visualPrompt }) =>
    ({ id, name, description: text(description), visualPrompt }));
  const shots = chosen.shots.map((s, i) => ({ ...s, index: i + 1 }));
  const review = await reviewScript({
    adaptedTitle, logline, characters, scenes, shots, stageOpenings: true, models: [writer],
    userPrompt: JSON.stringify({ ...direction, referenceAnalysis: source }),
    generate: async messages => ({ data: await ask('review', messages[0].content, messages[1].content) }),
  });
  const continuous = !replan && !count && raw.screenplay === 'inline' && Array.isArray(raw.shots) &&
    !raw.shots.some(s => s.castChanges?.length) ? continuousTakes(shots, times) : undefined;
  const changes = review.status === 'revised' ? review.changes.map(change => ({
    ...change, index: continuous?.index.get(change.index) ?? change.index,
  })) : [];
  return {
    adaptedTitle: review.status === 'revised' ? review.adaptedTitle ?? adaptedTitle : adaptedTitle, logline, characters, scenes, shots: continuous?.shots ?? shots, aspectRatio: ratio,
    visualStyle, genreTag: text(selected?.genreTag), suggestionId: selected?.id, recommendedVideoModel: model,
    videoModelMode: fixed ? 'fixed' : 'auto', recommendedKind: selected?.recommendedKind === 'comic-drama' ? 'comic-drama' : 'short-drama',
    ...(directed && { directorStatus: directed.status }),
    initialReview: review.status, initialReviewReason: review.reason,
    ...(review.status === 'invalid' && review.shotIndex && {
      initialReviewShot: continuous?.index.get(review.shotIndex) ?? review.shotIndex,
    }),
    reviewChanges: changes, modelUsed: writer,
  };
}
