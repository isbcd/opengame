/** Deterministic dialogue timing shared by the Studio preview and AMR planner. */
type Line = { speaker: string; text: string; startSec: number };
type Shot = { durationSec: number; lines: Line[]; sectionIndex?: number };
export type DramaScriptPlan = {
  roles: string[];
  turns: number;
  requestedSec?: number;
  warnings: ('dense' | 'timing' | 'overflow')[];
  shots: Shot[];
};

const VOICE_OVER = /^(?:旁白|画外音?|解说员?|narrator|announcer|off-?camera|voice[- ]?over|v\.?o\.?)$/iu;
const OFFSCREEN_CUE = /[（(][^（）()]*(?:旁白|画外|解说|off-?camera|voice[- ]?over|\bv\.?o\b)[^（）()]*[）)]/iu;
const SECTION = /^(?:[（(]\s*\d+\s*[)）]|第\s*\d+\s*段)\s*(\d+(?:\.\d+)?)\s*(?:秒|s|sec)$/iu;
const META = /^(?:画面(?:描述)?|场景|镜头|动作|音效|字幕|背景音乐|标题|脚本|时间|scene|camera|sfx|music|title|action)\s*\d*$/iu;
const SPEECH_CUE = /(?:大声|轻声|笑着|哭着|生气地|急忙|激动地)?(?:大?喊道?|问道|说道|说到|答道|回答道?|说|问|道)$/u;
const ACTION = /(?<=.)(?:身穿|穿着|西装|手持|拿着|看向|望向|面向|转向|跑向|走向|走进|从侧面|[红黄蓝绿白黑紫灰橙棕粉]色|[，,])/u;

export function isDramaVoiceOnly(prefix: string): boolean {
  return OFFSCREEN_CUE.test(prefix) || VOICE_OVER.test(dramaSpeakerName(prefix));
}

/** Extract the subject of a speech cue, never the person being addressed. */
export function dramaSpeakerName(prefix: string): string {
  const label = prefix.trim().replace(/^[【[]|[】\]]$/gu, '').replace(/[（(][^（）()]*[）)]/gu, '').trim();
  if (VOICE_OVER.test(label)) return label;
  if (META.test(label) || /^(?:https?|[0-9]+)$/iu.test(label)) return '';
  const subject = label.replace(SPEECH_CUE, '').replace(/\s+(?:says?|said|asks?|asked)(?:\s+to\s+.+)?$/iu, '');
  let name = subject.split(ACTION, 1)[0];
  if (subject !== label) name = name.replace(/(?<=.)(?:对着?|跟|向着?|冲着).+$/u, '');
  name = name.trim().replace(/^([男女]生)路人$/u, '$1');
  return /^[\p{L}\p{N}][\p{L}\p{M}\p{N} .'’_-]{0,23}$/u.test(name) ? name : '';
}

type Unit = { turn: number; speaker: string; text: string; seconds: number };
type Section = { seconds: number; units: Unit[] };
const SYLLABLE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const PRICE = /[$€£¥￥]?\p{N}+(?:[.,]\p{N}+)*(?:元|块|折|%)?/u;
const WORD = '(?:(?!' + SYLLABLE.source + ')[\\p{L}\\p{M}\\p{N}])+';
const SPEECH_UNIT = new RegExp('(' + SYLLABLE.source + ')|(' + PRICE.source + ')|' + WORD, 'gu');

// Keep whitespace and punctuation attached to the preceding word so joining the
// fragments of a split turn reproduces the exact original text.
function speechUnits(turn: number, speaker: string, text: string): Unit[] {
  const words = [...text.matchAll(SPEECH_UNIT)];
  return words.map((word, i) => ({
    turn, speaker,
    text: text.slice(i === 0 ? 0 : word.index, words[i + 1]?.index),
    seconds: word[1] ? 1 / 4.2 : word[2] ? word[2].length / 4.2 : 1 / 2.4,
  }));
}

function speechSeconds(units: Unit[]): number {
  return units.reduce((sum, unit) => sum + unit.seconds, 0);
}

// Prefer a change of speaker, then a clause boundary near the target time.
function cutIndex(units: Unit[], remaining: number, target: number): number {
  let best = 1;
  let bestCost = Infinity;
  let elapsed = 0;
  for (let i = 1; i <= units.length - remaining; i++) {
    const unit = units[i - 1];
    elapsed += unit.seconds;
    // Allow about two seconds of imbalance to finish a clause before cutting.
    const penalty = unit.turn !== units[i].turn ? 0 : /[。！？、，；,.!?;…]/u.test(unit.text) ? 0.4 : 2.5;
    const cost = Math.abs(target - elapsed) + penalty;
    if (cost < bestCost) {
      bestCost = cost;
      best = i;
    }
  }
  return best;
}

function timedLines(units: Unit[], durationSec: number): Line[] {
  const lines: Line[] = [];
  const total = speechSeconds(units);
  let elapsed = 0;
  for (const [i, unit] of units.entries()) {
    if (unit.turn !== units[i - 1]?.turn) {
      const startSec = Number((0.1 + (durationSec - 0.2) * elapsed / total).toFixed(3));
      lines.push({ speaker: unit.speaker, text: unit.text, startSec });
    } else {
      lines[lines.length - 1].text += unit.text;
    }
    elapsed += unit.seconds;
  }
  return lines;
}

function schedule(section: Section, sectionIndex?: number): Shot[] {
  const shots: Shot[] = [];
  let { seconds, units } = section;
  for (let count = Math.ceil(seconds / 10); count > 0; count--) {
    const total = speechSeconds(units);
    const cut = count === 1 ? units.length : cutIndex(units, count - 1, total / count);
    const spoken = units.slice(0, cut);
    const ideal = units.length >= count ? Math.round(seconds * speechSeconds(spoken) / total) : Math.round(seconds / count);
    const durationSec = Math.max(4, seconds - 10 * (count - 1), Math.min(10, seconds - 4 * (count - 1), ideal));
    shots.push({ durationSec, lines: timedLines(spoken, durationSec), ...(sectionIndex && { sectionIndex }) });
    units = units.slice(cut);
    seconds -= durationSec;
  }
  return shots;
}

export function planDramaScript(script: string, maxShots = 6): DramaScriptPlan {
  const plan: DramaScriptPlan = { roles: [], turns: 0, warnings: [], shots: [] };
  const limit = Number.isFinite(maxShots) ? Math.max(1, Math.floor(maxShots)) : 6;
  const sections: Section[] = [];
  const units: Unit[] = [];
  let unparsed = false;
  for (const raw of script.split(/\r\n?|\n/u)) {
    const line = raw.trim();
    if (!line) continue;
    const marker = SECTION.exec(line);
    if (marker) {
      const seconds = Number(marker[1]);
      sections.push({ seconds, units: [] });
      plan.requestedSec = (plan.requestedSec ?? 0) + seconds;
      continue;
    }
    if (/^[（(][^（）()]*[）)]$/u.test(line)) continue;
    const match = /^([^：:]{1,64})[:：]\s*(.+)$/u.exec(line);
    if (match && META.test(match[1].trim())) continue;
    const speaker = match && dramaSpeakerName(match[1]);
    if (!match || !speaker) {
      unparsed = true;
      continue;
    }
    const words = speechUnits(plan.turns, speaker, match[2]);
    if (!words.length) unparsed = true;
    plan.turns++;
    if (!isDramaVoiceOnly(match[1]) && !plan.roles.includes(speaker)) {
      plan.roles.push(speaker);
    }
    const section = sections.at(-1);
    for (const word of words) {
      units.push(word);
      section?.units.push(word);
    }
  }

  if (unparsed || !units.length) {
    if (sections.length) plan.warnings.push('timing');
    return plan;
  }
  if (sections.length) {
    const valid = sections[0].units[0] === units[0] && sections.every(s =>
      s.units.length && Number.isInteger(s.seconds) && s.seconds >= 4);
    const count = sections.reduce((sum, s) => sum + Math.ceil(s.seconds / 10), 0);
    if (!valid) plan.warnings.push('timing');
    if (count > limit) plan.warnings.push('overflow');
    if (!plan.warnings.length) {
      if (sections.some(s => speechSeconds(s.units) > s.seconds + 1e-6)) plan.warnings.push('dense');
      plan.shots = sections.flatMap((section, i) => schedule(section, i + 1));
      return plan;
    }
  }
  const natural = speechSeconds(units);
  const seconds = Math.max(4, Math.ceil(natural - 1e-6));
  if (seconds > limit * 10) {
    if (!plan.warnings.includes('overflow')) plan.warnings.push('overflow');
    plan.warnings.push('dense');
  }
  plan.shots = schedule({ seconds: Math.min(seconds, limit * 10), units });
  return plan;
}
