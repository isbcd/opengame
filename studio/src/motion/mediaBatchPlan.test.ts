import { expect, it } from 'vitest';
import { translate, type Translate } from '../i18n/messages';
import { nextMediaStep, type MediaState } from './mediaBatchPlan';

const t: Translate = (message, values) => translate('en', message, values);
const accounts = ['A', 'B', 'C'].map(user => ({ user, workspace: user + '-space', label: 'account-' + user }));
const conflict = (current: typeof accounts[number]) => ({ status: 409, code: 'DRAFT_OWNER_MISMATCH', current });

it('exhausts up to four slots, both batch owners and four successive session changes', () => {
  let scenarios = 0;
  for (let size = 1; size <= 4; size++) for (let mask = 0; mask < 4 ** size; mask++) {
    const slots = Array.from({ length: size }, (_, i) => (mask >> (2 * i)) & 3);
    for (const owner of accounts.slice(0, 2)) for (let sequence = 0; sequence < 81; sequence++) {
      const accepted = new Set<number>();
      const state: MediaState<number> = { owner, unknown: [], fresh: 0 };
      slots.forEach((slot, index) => {
        if (slot === 0) accepted.add(index);
        else if (slot === 3) state.fresh++;
        else state.unknown.push({ owner: accounts[slot - 1], request: index });
      });
      let step = nextMediaStep(state, t);
      let id = size;
      // Follow the displayed account after the four arbitrary sessions.
      for (let click = 0; click < 7 && step; click++) {
        const target = step.owner!;
        const session = click < 4 ? accounts[Math.floor(sequence / 3 ** click) % 3] : target;
        if (!step.notice?.includes(target.label!)) throw Error('Missing planned owner in notice');
        if (step.check.some(item => item.owner?.workspace !== target.workspace || item.owner.user !== target.user)) throw Error('Mixed lookup');
        if (step.send && step.rest.owner?.user !== target.user) throw Error('Mixed generation');
        if (step.send + step.check.length === 0) throw Error('No progress');
        if (session.user === target.user) {
          for (const item of step.check) accepted.add(item.request);
          for (let i = 0; i < step.send; i++) accepted.add(id++);
          step = nextMediaStep(step.rest, t);
        } else {
          const retry = { ...step.rest, unknown: [...step.check, ...step.rest.unknown], fresh: step.rest.fresh + step.send };
          const prior = step;
          step = nextMediaStep(retry, t, conflict(session));
          if (prior.check.length && step?.owner?.user !== target.user) throw Error('Unknown item reassigned');
        }
        if (accepted.size > size) throw Error('Duplicate acceptance');
      }
      if (step || accepted.size !== size) throw Error('Incomplete batch');
      scenarios++;
    }
  }
  expect(scenarios).toBe(55080);
});
