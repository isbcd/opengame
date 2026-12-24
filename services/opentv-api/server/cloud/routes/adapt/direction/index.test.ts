import { strict as assert } from 'node:assert';
import { it } from 'node:test';
import { chooseProfile, directDraft } from './index.ts';
import { shootingShots, takePrompt } from '../workflow.ts';
import { orderedShots, planMissing, productionScript } from '../shots.ts';
import { readerWindows } from '../../../workers/media/ffmpeg.ts';

const option = { model: 'wan3.0-video-prime', label: 'Wan', ratios: ['9:16'], durations: [5, 10], audio: true, resolution: '720p' };
const actor = { id: 'a', name: '小安', visualPrompt: '长发', voiceStyle: '轻声', photoUrl: 'untrusted' };
const take = {
  takeId: 't', title: '拆信', sceneId: 's', characterIds: ['a'], durationSec: 5,
  camera: '跟拍', visualPrompt: '小安手握信封', motionPrompt: '小安拆开信封。',
  lines: [{ speakerName: '小安', text: '真有回信啊？', startSec: 1, endSec: 2.5 }],
};
const raw = { adaptedTitle: '回信', logline: '她终于收到回信。', characters: [actor],
  scenes: [{ id: 's', name: '门前', visualPrompt: '木门' }], shots: [take] };
const context = { analysis: { suggestions: [{ id: '1', title: '回信' }, { id: '2', title: '另一个方向' }] } };

it('selects only enabled compatible profiles and respects a fixed model', () => {
  const options = [option, { ...option, model: 'happywan', durations: [4, 8] }];
  assert.equal(chooseProfile(options, '9:16').model, option.model);
  assert.deepEqual(chooseProfile(options, '9:16', 'alibaba/happywan/image-to-video').times, [4, 8]);
  assert.throws(() => chooseProfile(options, '9:16', 'absent'));
  assert.throws(() => chooseProfile(options, '16:9'));
});

it('uses the bundled guides and selected direction, repairs timing once, reviews openings and strips fake cast links', async () => {
  const calls: string[] = [];
  const result = await directDraft(context, { suggestionId: '1' }, [option], 'writer', false, async (phase, system, user) => {
    calls.push(phase);
    assert.doesNotMatch(user, /另一个方向/);
    if (phase === 'review') return { starts: [{ index: 1, evidence: '拆开信封', action: '拆信', opening: '信封尚未拆开' }], edits: [] };
    assert.match(system, /短剧对白与排镜/);
    return phase === 'repair' ? raw : { ...raw, shots: [{ ...take, durationSec: 8 }] };
  });
  assert.deepEqual(calls, ['write', 'repair', 'review']);
  assert.equal(result.initialReview, 'revised');
  assert.equal(result.shots[0].visualPrompt, '信封尚未拆开');
  assert.equal('photoUrl' in result.characters[0], false);
});

it('keeps original timing after an unsupported review edit and never retries a provider failure', async () => {
  const result = await directDraft(context, {}, [option], 'writer', false, async phase =>
    phase === 'write' ? raw : { edits: [{ index: 1, evidence: '不存在', issue: '无依据', patch: { camera: '全景' } }] });
  assert.equal(result.initialReview, 'invalid');
  assert.equal(result.initialReviewReason, 'evidence');
  assert.equal(result.initialReviewShot, 1);
  assert.equal(result.shots[0].camera, '跟拍');
  let calls = 0;
  await assert.rejects(directDraft(context, {}, [option], 'writer', false, async () => {
    calls++;
    throw new Error('network');
  }));
  assert.equal(calls, 1);
});

it('forwards edited dialogue once, voice cues and action continuity only inside a continuous scene', () => {
  const shots = shootingShots([{ ...take, index: 1 }, { ...take, index: 2, handoff: 'reverse', motionPrompt: '她笑了。',
    dialogue: '小安：是你的信啊。' }]);
  const prompt = takePrompt(shots, 1, [actor]);
  assert.match(prompt, /同一时刻反打.*拆开信封/);
  assert.match(prompt, /1–2.5秒 小安.*轻声/);
  assert.doesNotMatch(prompt, /真有回信/);
  assert.equal(prompt.split('是你的信啊。').length, 2);
  for (const patch of [{ timeJump: true }, { sceneId: 'different' }, { handoff: 'reset' as const }]) {
    assert.doesNotMatch(takePrompt([shots[0], { ...shots[1], ...patch }], 1, [actor]), /拆开信封/);
  }
});

it('keeps the whole episode including the last seconds and overlaps long source windows', () => {
  assert.deepEqual(readerWindows(197), [{ start: 0, end: 197 }]);
  const long = readerWindows(1800);
  assert.equal(long.at(-1)?.end, 1800);
  assert.equal(long[1].start, long[0].end - 2);
});

it('keeps the second camera and shifts its cues on a continuous native take', async () => {
  const profile = { ...option, durations: [12, 24, 30] };
  assert.deepEqual(chooseProfile([profile], '9:16').times, [12, 24]);
  const a = { ...take, durationSec: 12 };
  const b = { ...a, takeId: 'b', camera: '侧面特写', handoff: 'reverse', motionPrompt: '小安放下信纸。',
    lines: [{ speakerName: '小安', text: '你等着，我马上到。', startSec: 1, endSec: 3 }] };
  const plan = { ...raw, shots: [a, b, { ...a, takeId: 'c', handoff: 'reset' }] };
  const result = await directDraft(context, {}, [profile], 'writer', false, async phase =>
    phase === 'write' ? plan : { edits: [{ index: 3, evidence: '拆开信封', issue: '仅拍手部', patch: { camera: '手部特写' } }] });
  assert.deepEqual(result.shots.map(s => [s.index, s.durationSec]), [[1, 24], [2, 12]]);
  assert.deepEqual(result.reviewChanges, [{ index: 2, issue: '仅拍手部' }]);
  const joined = result.shots[0];
  assert.deepEqual(joined.lines, [...a.lines, { ...b.lines[0], startSec: 13, endSec: 15 }]);
  assert.match(joined.motionPrompt, /全段第12–24秒.*侧面特写.*放下信纸/u);
  assert.equal(joined.dialogue, '小安：真有回信啊？\n小安：你等着，我马上到。');
});

it('keeps separate takes for unsupported durations, explicit counts, replans and discontinuities', async () => {
  const a = { ...take, durationSec: 12 };
  const b = { ...a, handoff: 'continue', takeId: 'b' };
  const plan = { ...raw, screenplay: 'inline', shots: [a,b] };
  const generate = (patch = {}, input = {}, durations = [12,24], replan = false) =>
    directDraft(context, input, [{ ...option, durations }], 'writer', replan, async phase =>
      phase === 'write' ? { ...plan, shots: [a, { ...b, ...patch }] } : { edits: [] });
  for (const data of [await generate({}, {}, [12]), await generate({}, { shotCount: 2 }),
    await generate({}, {}, [12,24], true), await generate({ timeJump: true }), await generate({ handoff: 'reset' })]) {
    assert.deepEqual(data.shots.map(s => s.durationSec), [12,12]);
  }
});

it('carries the completed action through both explicit and automatic joins without shifting dialogue', async () => {
  const a = { ...take, durationSec: 6, motionPrompt: '0–3秒：小安走近柜台。3–6秒：小安放下车票。' };
  for (const takeId of [a.takeId, 'b']) {
    const b = { ...a, takeId, handoff: 'reverse', camera: '侧面近景', visualPrompt: '小安站在柜台前',
      motionPrompt: '0–2秒：小安放下车票。2–6秒：小安转身看向门外。',
      lines: [{ speakerName: '小安', text: '车到了。', startSec: 2, endSec: 4 }] };
    const result = await directDraft(context, {}, [{ ...option, durations: [6, 12] }], 'writer', false,
      async phase => phase === 'write' ? { ...raw, shots: [a,b] } : { edits: [] });
    assert.deepEqual(result.shots.map(s => s.durationSec), [12]);
    const [joined] = shootingShots(result.shots);
    const script = productionScript.parse({ projectId: 'p', canvasId: 'c', runId: 'r', shots: [joined] });
    const shots = orderedShots(script, { nodes: [{ id: 'shot-1', type: 'video', data: {
      model: option.model, prompt: takePrompt([joined], 0, []), durationSec: joined.durationSec, aspectRatio: '9:16',
    } }] });
    const [order] = planMissing(shots, { ...option, durations: [6, 12] }, false);
    const { prompt, duration, model } = JSON.parse(order.body);
    assert.equal(duration, 12);
    assert.equal(model, option.model);
    assert.equal(prompt.match(/小安放下车票/g)?.length, 1);
    assert.match(prompt, /全段第6–12秒.*侧面近景.*0–2秒：承接.*2–6秒：小安转身看向门外/u);
    assert.deepEqual(joined.lines?.[1], { ...b.lines[0], startSec: 8, endSec: 10 });
  }
});

it('plans an exact runtime from the live model durations, retaining fixed model and shot count constraints', async () => {
  const sparse = { ...option, durations: [4,9] };
  assert.deepEqual(chooseProfile([sparse], '9:16', undefined, 30).plan, [4,4,4,9,9]);
  assert.deepEqual(chooseProfile([{ ...option, durations: [5,10,30] }], '9:16', undefined, 30, 1).plan, [30]);
  const limited = { ...option, durations: [4,8] };
  const alternate = { ...option, model: 'alternate' };
  assert.equal(chooseProfile([limited, alternate], '9:16', undefined, 30).model, 'alternate');
  for (const input of [{ videoModelMode: 'fixed', videoModel: limited.model }, { shotCount: 2 }]) {
    await assert.rejects(directDraft(context, { targetDurationSec: 30, ...input }, [limited, alternate],
      'writer', false, async () => assert.fail('no paid request for an impossible combination')),
    { message: 'ADAPT_TARGET_DURATION_UNSUPPORTED' });
  }
});

function draftSeconds(...seconds: number[]) {
  return { ...raw, shots: seconds.map((durationSec, i) => ({ ...take, takeId: 't' + i, handoff: 'reset', durationSec })) };
}

it('rewrites a 60-second proposal for a 30-second request without scaling shots or treating source runtime as the target', async () => {
  const calls: string[] = [];
  const generated = draftSeconds(10,10,10,10,10,10);
  const result = await directDraft({ analysis: { durationSec: 197 } }, { targetDurationSec: 30 },
    [{ ...option, durations: [7,10,11,12] }], 'writer', false, async (phase, system, user) => {
      calls.push(phase);
      if (phase === 'review') return { edits: [] };
      if (phase === 'repair') {
        assert.match(system, /初稿合计 60 秒.*恰好 30 秒/);
        assert.match(system, /10\+10\+10=30/);
        return draftSeconds(7,11,12);
      }
      assert.doesNotMatch(system, /全片合计不超过 60|无需拍满/);
      const data = JSON.parse(user);
      assert.equal(data.referenceAnalysis.durationSec, 197);
      assert.equal(data.productionBudget.targetDurationSec, 30);
      assert.equal(data.productionBudget.maxTotalSeconds, 30);
      assert.deepEqual(data.productionBudget.suggestedTakeSeconds, [10,10,10]);
      return generated;
    });
  assert.deepEqual(calls, ['write','repair','review']);
  assert.equal(result.targetDurationSec, 30);
  assert.deepEqual(result.shots.map(s => s.durationSec), [7,11,12]);
  assert.deepEqual(generated.shots.map(s => s.durationSec), [10,10,10,10,10,10]);
});

it('never publishes a wrong runtime, an unsupported take or a wrong explicit take count after a failed repair', async () => {
  for (const durations of [[10,10], [8,12,10], [10,10,5,5]]) {
    const calls: string[] = [];
    await assert.rejects(directDraft(context, { targetDurationSec: 30, shotCount: 3 }, [option], 'writer', true, async phase => {
      calls.push(phase);
      return draftSeconds(...durations);
    }), { message: 'ADAPT_TARGET_DURATION_MISMATCH' });
    assert.deepEqual(calls, ['write','repair']);
  }
});

it('keeps the 60-second ceiling and flexible pacing when no duration was requested', async () => {
  for (const seconds of [[10,5], [10,10,10,10,10,10]]) {
    const result = await directDraft(context, {}, [option], 'writer', false, async (phase, _system, user) => {
      if (phase === 'review') return { edits: [] };
      assert.equal(phase, 'write');
      assert.deepEqual(JSON.parse(user).productionBudget, { allowedTakeSeconds: [5,10], maxTotalSeconds: 60 });
      return draftSeconds(...seconds);
    });
    assert.equal(result.targetDurationSec, undefined);
    assert.deepEqual(result.shots.map(s => s.durationSec), seconds);
  }
  await assert.rejects(directDraft(context, {}, [option], 'writer', false,
    async () => draftSeconds(10,10,10,10,10,10,5)), /Invalid shooting plan/);
});

it('borrows silence for the last exchange without speeding up speech, changing words or adding a repair call', async () => {
  const draft = draftSeconds(10,10,10,10,10,10);
  const lines = [
    { speakerName: '小安', text: '等等。', startSec: 1, endSec: 2 },
    { speakerName: '小安', text: '这信是谁写的？', startSec: 6, endSec: 7.9 },
    { speakerName: '来客', text: '你要找的人就在门外。', startSec: 8.1, endSec: 9.9 },
  ];
  draft.characters = [...draft.characters, { ...actor, id: 'b', name: '来客' }];
  draft.shots[5].characterIds = ['a','b'];
  draft.shots[5].lines = lines;
  const calls: string[] = [];
  const result = await directDraft(context, { targetDurationSec: 60, shotCount: 6 }, [option], 'writer', false, async phase => {
    calls.push(phase);
    return phase === 'review' ? { edits: [] } : draft;
  });
  assert.deepEqual(calls, ['write','review']);
  assert.deepEqual(result.shots.map(s => s.durationSec), [10,10,10,10,10,10]);
  const last = result.shots[5];
  assert.deepEqual(last.lines[0], lines[0]);
  assert.equal(last.lines[2].endSec, 9);
  for (const [i, line] of last.lines.entries()) {
    assert.equal(line.speakerName, lines[i].speakerName);
    assert.equal(line.text, lines[i].text);
    assert.ok(line.startSec >= (last.lines[i - 1]?.endSec ?? 0));
    assert.ok(Math.abs(line.endSec - line.startSec - (lines[i].endSec - lines[i].startSec)) < 1e-8);
  }
  assert.match(takePrompt(shootingShots(result.shots), 5, []), /7\.2–9秒 来客.*你要找的人就在门外/);
});

it('keeps the first camera setup intact and reserves the correct tail for returning speakers', async () => {
  for (const [text, startSec, endSec] of [['等等。', 7.6, 9.6], ['真正的回信就在门外。', 7.2, 9.2]] as const) {
    const first = { speakerName: '小安', text: '到了。', startSec: 4, endSec: 5 };
    const shots = [{ ...take, lines: [first] },
      { ...take, lines: [{ speakerName: '小安', text, startSec: 3, endSec: 5 }] }];
    const result = await directDraft(context, {}, [option], 'writer', false, async phase =>
      phase === 'write' ? { ...raw, shots } : { edits: [] });
    assert.equal(result.shots.length, 1);
    assert.equal(result.shots[0].durationSec, 10);
    assert.deepEqual(result.shots[0].lines, [first,
      { speakerName: '小安', text, startSec, endSec }]);
  }
});

it('never moves dialogue across joined camera sections or squeezes a full take to fake a safe cut', async () => {
  const line = { speakerName: '小安', text: '真正的回信就在门外。', startSec: 0, endSec: 5 };
  for (const opening of [[], [{ ...take, lines: [] }]]) {
    const calls: string[] = [];
    const shots = [...opening, { ...take, lines: [line] }];
    await assert.rejects(directDraft(context, {}, [option], 'writer', false, async phase => {
      calls.push(phase);
      return { ...raw, shots };
    }), { message: 'ADAPT_DIALOGUE_TIMING_CONFLICT' });
    assert.deepEqual(calls, ['write','repair']);
  }
});
