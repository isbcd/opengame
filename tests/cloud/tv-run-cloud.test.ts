import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { it } from 'node:test';
import { ApiError } from '../../packages/opentv-studio/web/src/api/job-poll.ts';
import { cloudEn, cloudZh } from '../../packages/opentv-studio/web/src/i18n/cloud.ts';

// Exercise the cloud branch of runNode without booting the desktop store or making requests.
const studio = new URL('../../packages/opentv-studio/web/src/', import.meta.url);
const actions = new URL('store/workflowActions.ts', studio).href;
const fixture = 'data:text/javascript,' + encodeURIComponent(`
  export { getTranslations } from '${new URL('i18n/index.ts', studio)}';
  export { ApiError, JobCancelledError } from '${new URL('api/job-poll.ts', studio)}';
  export const api = {}, isCloud = () => true;
  export let findDownstreamNodeIds, getDirectorBranches, getStaleNodeIds, isWorkflowSource,
    mediaLimitMessage, selectTextModels, trackUiClick, canvasKey, linkBilling;
`);
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL === actions) return { url: fixture, shortCircuit: true };
    return next(specifier, context);
  },
});
const { runNode } = await import(actions);
const { api } = await import(fixture);
hooks.deregister();

for (const [code, status, key] of [
  ['MODEL_UNPRICED', 409, 'unpriced'],
  ['INVALID_RESOLUTION', 400, 'invalidResolution'],
  ['MISSING_UPSTREAM_ASSET', 400, 'missingUpstreamAsset'],
  ['INVALID_GRAPH', 422, 'invalidGraph'],
  ['QUOTE_CHANGED', 409, 'changed'],
  ['REVISION_CONFLICT', 409, 'changed'],
  ['UNKNOWN_CONFLICT', 409, 'failed'],
  ['UNKNOWN_ERROR', 503, 'failed'],
] as const) {
  it(`runCloud displays localized copy for ${code} without exposing provider text`, async () => {
    api.quoteBatch = async () => { throw new ApiError(code, status, { message: 'Private provider detail' }); };
    for (const [locale, copy] of [['zh-CN', cloudZh], ['en-US', cloudEn]] as const) {
      const toasts: string[][] = [];
      const state = {
        locale, jobs: [],
        getActiveCanvas: () => ({ projectId: 'p', id: 'c', nodes: [{ id: 'node' }] }),
        pushToast: (...args: string[]) => toasts.push(args),
      };
      await runNode({
        store: { getState: () => state }, signal: new AbortController().signal,
        prepareCanvas: async () => 'revision',
      }, 'node');
      assert.deepEqual(toasts, [[key === 'unpriced' ? copy.film.unpriced : copy[key], 'error']]);
    }
  });
}
