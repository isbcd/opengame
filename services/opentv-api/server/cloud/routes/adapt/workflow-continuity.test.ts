import assert from 'node:assert/strict';
import { it } from 'node:test';
import { orderedShots, planMissing, productionScript } from './shots.ts';
import { takePrompt } from './workflow.ts';

const first = { index: 1, sceneId: 'station', durationSec: 12, dialogue: '老宋：怎么是你？' };
const next = { index: 2, sceneId: 'station', durationSec: 12, handoff: 'reverse' as const,
  motionPrompt: '0–2秒：她朝另一侧走去。', dialogue: '小钱：车要开了。' };

function requestAfter(motionPrompt: string) {
  const shots = [{ ...first, motionPrompt }, next];
  const script = productionScript.parse({ projectId: 'p', canvasId: 'c', runId: 'r', shots });
  const nodes = shots.map((shot, index) => ({
    id: 'shot-' + shot.index, type: 'video',
    data: { model: 'm', prompt: takePrompt(shots, index, []), durationSec: 12, aspectRatio: '9:16' },
  }));
  const option = { model: 'm', label: 'm', ratios: ['9:16'], durations: [12], resolution: '720p', audio: true };
  return JSON.parse(planMissing(orderedShots(script, { nodes }), option, false)[1].body).prompt as string;
}

it('carries a prop transfer across a reaction cut without replaying the old clock or dialogue', () => {
  const motion = '0–2秒：她走进车站。2–6秒：她在柱边停下。6–8.2秒：箱子落在座椅下。8.2–11秒：她蹲下伸手，9.5秒起开口。11–12秒：她抬头。';
  const prompt = requestAfter(motion);
  assert.match(prompt, /反打.*勿重演.*柱边.*座椅下.*蹲下.*抬头/);
  assert.doesNotMatch(prompt, /走进车站|怎么是你|8\.2|9\.5|11–12/);
  assert.equal(prompt.match(/车要开了/g)?.length, 1);
  assert.match(prompt, /0–2秒：她朝另一侧走去/);
  assert.equal(requestAfter(motion.replace('座椅下', '窗台上')), prompt.replace('座椅下', '窗台上'));
});

it('strips English time ranges and retains the latest physical state in order', () => {
  const prompt = requestAfter('0–5s: He grips the railing. 5.1s-10s: He drops the key. 10-12s: She looks down.');
  assert.match(prompt, /grips the railing.*drops the key.*looks down/);
  assert.doesNotMatch(prompt, /5\.1s|12s/);
});

it('leaves old camera setup and sub-shot clocks behind when continuing a grouped take', () => {
  const motionPrompt = '全段第0–6秒（以下动作从本小节0秒算起）：0–6秒：她向后退。\n' +
    '全段第6–12秒（以下动作从本小节0秒算起）：远景。换机位，状态接前一刻：背对车门。0–5秒：她把钥匙递给老宋。5–6秒：他点头。';
  const prompt = takePrompt([{ ...first, motionPrompt }, { ...next, handoff: 'continue' }], 1, []);
  assert.match(prompt, /同机位.*钥匙递给老宋.*他点头/);
  assert.doesNotMatch(prompt, /全段第|远景|背对车门|5–6秒|反打/);
});

it('keeps legacy prose bounded and drops prior state at discontinuities', () => {
  const shot = { ...first, motionPrompt: '很长'.repeat(500) + '。雨伞留在墙边。她转身。\n' };
  const prompt = takePrompt([shot, next], 1, []);
  assert.match(prompt, /雨伞留在墙边.*她转身/);
  assert.ok(prompt.length < 320);
  for (const boundary of [{ handoff: 'reset' as const }, { timeJump: true }, { sceneId: 'park' }, { sceneId: undefined }]) {
    assert.doesNotMatch(takePrompt([shot, { ...next, ...boundary }], 1, []), /雨伞|勿重演/);
  }
});
