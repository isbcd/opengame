import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPricingEntryTracker, pricingEntryFields, pricingExperimentArm, pricingExperimentLocallyDisabled, trackPricingEntry } from '../shared/pricing-experiment-tracking.ts';
import { pricingExperimentHooks } from '../shared/pricing-experiment.ts';
import { YEAR_END_STARTS_AT, YEAR_END_ENDS_AT } from '../shared/year-end-campaign.ts';
import { createTracker, validProperties, type PendingEvent } from '../tracking/core.ts';
import { omEvents } from '../tracking/events.ts';
import { authenticateConfig, selected } from '../shared/pricing-rollout-contract.ts';
import { PricingRollout, pricingConfigPublicKey, pricingConfigUrl } from '../shared/pricing-rollout.ts';
import { resolveFullAppCommit } from '../shared/build-info.ts';
import { deploymentMode } from '../gateway/agent-runtimes.ts';
import { unknownDevice, type DeviceIdentity } from '../tracking/device.ts';

const device = (index: number): DeviceIdentity => ({
  device_id: 'omd_' + createHash('sha256').update(String(index)).digest('hex'),
  device_id_source: 'platform',
});
const assignedRollout = { state: 'assigned' as const, generation: 2, revision: 2 };
const input = {
  product: 'opengame', env: {}, mode: 'local' as const, state: 'signed-out' as const, hookId: 'header_pricing',
  entryId: '00000000-0000-4000-8000-000000000001', occurredAt: '2026-12-08T12:00:00.000Z', device: device(1),
};

test('default is a non-enrolled control baseline, using only the existing entry identifier', () => {
  const fields = pricingEntryFields(input)!;
  assert.equal(pricingExperimentLocallyDisabled({}), false);
  assert.equal(pricingExperimentLocallyDisabled({ OPENGAME_PRICING_AA_ENABLED: 'off' }), true);
  assert.equal(fields.experiment_phase, 'baseline');
  assert.equal(fields.experiment_arm, 'control');
  assert.equal(fields.entry_id, input.entryId);
  assert.equal(validProperties(omEvents, 'pricing_entry_attribution', fields), true);
  assert.equal(JSON.stringify(fields).includes(input.device.device_id), false);
});

test('A/A assigns the same device across permanent surfaces and entries, including new sessions', () => {
  const env = { OPENGAME_PRICING_AA_ENABLED: '1' };
  const at = new Date(YEAR_END_ENDS_AT).toISOString();
  const eligible = { ...input, env, occurredAt: at, surface: 'header', campaignState: 'inactive', rollout: assignedRollout };
  const first = pricingEntryFields(eligible)!;
  for (const surface of ['header', 'sidebar']) {
    const next = pricingEntryFields({ ...eligible, surface, entryId: '00000000-0000-4000-8000-000000000002', device: device(1) })!;
    assert.equal(next.experiment_phase, 'aa');
    assert.equal(next.experiment_arm, first.experiment_arm);
    assert.equal(next.hook_id, 'header_pricing');
    assert.equal(next.pricing_surface, surface);
    assert.equal(validProperties(omEvents, 'pricing_entry_attribution', next), true);
  }
  const unknown = pricingEntryFields({ ...eligible, device: unknownDevice })!;
  assert.equal(unknown.experiment_phase, 'baseline');
  assert.equal(unknown.pricing_rollout_state, 'device_unknown');
  assert.equal(unknown.pricing_device_known, false);
  assert.equal(pricingExperimentArm({ device_id: 'unknown', device_id_source: 'platform' }), 'unassigned');
  const arms = Array.from({ length: 1000 }, (_, i) => pricingExperimentArm(device(i)));
  const controls = arms.filter(arm => arm === 'control').length;
  assert.ok(controls > 450 && controls < 550);
  assert.equal(arms.filter(arm => arm === 'unassigned').length, 0);
});

test('requires the exclusive campaign end on the server and explicit inactive permanent surfaces', () => {
  const env = { OPENGAME_PRICING_AA_ENABLED: '1' };
  const eligible = { ...input, env, surface: 'header', campaignState: 'inactive', occurredAt: new Date(YEAR_END_ENDS_AT).toISOString(), rollout: assignedRollout };
  for (const now of [YEAR_END_STARTS_AT - 1, YEAR_END_STARTS_AT, YEAR_END_ENDS_AT - 1]) {
    assert.equal(pricingEntryFields({ ...eligible, occurredAt: new Date(now).toISOString() })!.experiment_phase, 'baseline');
  }
  assert.equal(pricingEntryFields(eligible)!.experiment_phase, 'aa');
  for (const patch of [
    { campaignState: 'active' }, { campaignState: 'preview' }, { campaignState: 'unknown' },
    { campaignState: undefined }, { campaignState: 'forged' }, { surface: 'other' },
    { surface: 'unknown' }, { surface: undefined }, { surface: 'forged' }, { occurredAt: 'invalid' },
    ...pricingExperimentHooks.filter(hookId => hookId !== 'header_pricing').map(hookId => ({ hookId })),
  ]) {
    const fields = pricingEntryFields({ ...eligible, ...patch })!;
    assert.equal(fields.experiment_phase, 'baseline');
    assert.equal(fields.experiment_arm, 'control');
  }
  assert.equal(pricingEntryFields({ ...eligible, surface: 'forged' })!.pricing_surface, 'unknown');
  assert.equal(pricingEntryFields({ ...eligible, hookId: 'bf_banner' })!.pricing_surface, 'unknown');
  assert.equal(pricingEntryFields({ ...eligible, campaignState: 'forged' })!.pricing_campaign_state, 'unknown');
  const { pricing_surface, pricing_campaign_state, ...legacyFields } = pricingEntryFields(input)!;
  assert.equal(pricing_surface, 'unknown');
  assert.equal(pricing_campaign_state, 'unknown');
  assert.equal(validProperties(omEvents, 'pricing_entry_attribution', legacyFields), true);
  assert.equal(validProperties(omEvents, 'pricing_entry_attribution', { ...legacyFields, pricing_surface: 'forged' }), false);
});

test('requires a verified rollout decision, even with the former environment opt-in', () => {
  const eligible = { ...input, surface: 'header', campaignState: 'inactive', occurredAt: new Date(YEAR_END_ENDS_AT).toISOString() };
  for (const env of [{}, { OPENGAME_PRICING_AA_ENABLED: '1' }]) {
    const fields = pricingEntryFields({ ...eligible, env })!;
    assert.equal(fields.experiment_phase, 'baseline');
    assert.equal(fields.pricing_rollout_state, 'config_unavailable');
  }
  assert.equal(pricingEntryFields({ ...eligible, rollout: { state: 'assigned' } })!.experiment_phase, 'baseline');
  const disabled = pricingEntryFields({ ...eligible, env: { OPENGAME_PRICING_AA_ENABLED: '0' }, rollout: assignedRollout })!;
  assert.equal(disabled.experiment_phase, 'baseline');
  assert.equal(disabled.pricing_rollout_state, 'local_off');
  const unknown = pricingEntryFields({ ...eligible, device: unknownDevice })!;
  assert.equal(unknown.pricing_device_known, false);
  assert.equal(unknown.pricing_rollout_state, 'config_unavailable');
  const assigned = pricingEntryFields({ ...eligible, rollout: assignedRollout })!;
  assert.equal(assigned.experiment_phase, 'aa');
  assert.equal(assigned.pricing_rollout_generation, 2);
  assert.equal(assigned.pricing_rollout_revision, 2);
  assert.equal(validProperties(omEvents, 'pricing_entry_attribution', assigned), true);
});

test('excludes noneligible products, runtime, account states, and invalid entry data', () => {
  for (const patch of [
    { product: 'openmotion' }, { env: { OPENMOTION_DEPLOYMENT_MODE: 'cloud' } },
    { env: { OPENMOTION_DEPLOYMENT_MODE: 'hybrid' } },
    { mode: deploymentMode({ MOTION_DEPLOYMENT_MODE: 'cloud' }) },
    { mode: deploymentMode({ MOTION_DEPLOYMENT_MODE: 'hybrid' }) },
    { state: 'authorizing' as const }, { state: 'signed-in' as const },
    { state: 'unavailable' as const }, { state: 'reauth-required' as const },
    { hookId: 'studio_free_gate' }, { hookId: 'bf_modal_image' }, { entryId: 'not-a-uuid' },
  ]) assert.equal(pricingEntryFields({ ...input, ...patch }), undefined);
});

test('respects telemetry opt-out and browser DNT before recording a guest entry', async t => {
  for (const [key, value] of Object.entries({
    OPENMOTION_PRODUCT: 'opengame', MOTION_DEPLOYMENT_MODE: 'local', OPENMOTION_DEPLOYMENT_MODE: 'local', OPENGAME_PRICING_AA_ENABLED: '0',
  })) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
  const events: PendingEvent[] = [];
  const tracking = createTracker({ registry: omEvents, entrypoint: 'mcp', enabled: true,
    flushIntervalMs: 0, send: async batch => { events.push(...batch); return 'accepted'; } });
  t.after(() => tracking.close());
  const params = new URLSearchParams({ pricing_entry_id: input.entryId, pricing_hook_id: input.hookId });
  await trackPricingEntry(tracking, 'signed-out', params, true, 'local');
  tracking.setEnabled(false);
  await trackPricingEntry(tracking, 'signed-out', params, false, 'local');
  tracking.setEnabled(true);
  await trackPricingEntry(tracking, 'authorizing', params, false, 'local');
  assert.equal(tracking.pending(), 0);
  await trackPricingEntry(tracking, 'signed-out', params, false, 'local');
  await tracking.flush();
  assert.equal(events.length, 1);
  assert.equal(events[0].event, 'pricing_entry_attribution');
  assert.equal(events[0].entrypoint, 'mcp');
  assert.equal(events[0].properties.entry_id, input.entryId);
  assert.equal(events[0].properties.experiment_phase, 'baseline');
  assert.equal(events[0].properties.experiment_arm, 'control');
  assert.equal(events[0].properties.pricing_surface, 'unknown');
  assert.equal(events[0].properties.pricing_campaign_state, 'unknown');
  assert.equal('device_id' in events[0].properties, false);
});

test('records only a local guest read through the account HTTP route and honors its DNT header', async t => {
  const { fixture } = await import('./fixtures.ts');
  const { transport } = await import('./http.ts');
  const { gatewayFor } = await import('../gateway/service.ts');
  const { loadDeviceIdentity } = await import('../tracking/device.ts');
  for (const [key, value] of Object.entries({
    OPENMOTION_PRODUCT: 'opengame', MOTION_DEPLOYMENT_MODE: 'local',
    OPENMOTION_DEPLOYMENT_MODE: 'local', OPENGAME_PRICING_AA_ENABLED: '0',
  })) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
  await loadDeviceIdentity(); // Warm the same cached identity used by the independent event task.
  await fixture(async store => {
    const events: PendingEvent[] = [];
    const tracking = createTracker({ registry: omEvents, entrypoint: 'mcp', enabled: true,
      flushIntervalMs: 0, send: async batch => { events.push(...batch); return 'accepted'; } });
    try {
      const gateway = gatewayFor(store, tracking);
      const guest = { state: 'signed-out', consoleUrl: 'https://open-design.ai/cloud' } as const;
      const summary = t.mock.method(gateway.account, 'summary', async () => guest);
      const http = transport(store, { tracking });
      const path = '/motion-api/settings/account?pricing_hook_id=header_pricing&pricing_entry_id=' + input.entryId;
      const dnt = await http(path, { headers: { DNT: '1' } });
      assert.equal(dnt.status, 200);
      assert.deepEqual(await dnt.json(), guest);
      await tracking.flush();
      assert.equal(events.length, 0);
      const normal = await http(path);
      assert.equal(normal.status, 200);
      assert.deepEqual(await normal.json(), guest);
      await tracking.flush();
      assert.equal(summary.mock.calls.length, 2);
      assert.equal(events.length, 1);
      assert.equal(events[0].event, 'pricing_entry_attribution');
      assert.equal(events[0].properties.entry_id, input.entryId);
      assert.equal(events[0].properties.pricing_surface, 'unknown');
      for (const surface of ['header', 'sidebar', 'other']) {
        const query = path + '&pricing_surface=' + surface + '&pricing_campaign_state=inactive';
        assert.deepEqual(await (await http(query)).json(), guest);
        await tracking.flush();
        assert.equal(events.at(-1)?.properties.pricing_surface, surface);
        assert.equal(events.at(-1)?.properties.pricing_campaign_state, 'inactive');
      }
      await http(path + '&pricing_surface=header&pricing_surface=sidebar&pricing_campaign_state=inactive');
      await tracking.flush();
      assert.equal(events.at(-1)?.properties.pricing_surface, 'unknown');
      await http(path + '&pricing_surface=header&pricing_campaign_state=inactive&pricing_campaign_state=preview');
      await tracking.flush();
      assert.equal(events.at(-1)?.properties.pricing_campaign_state, 'unknown');
      const before = events.length;
      for (const duplicate of ['&pricing_hook_id=header_pricing', '&pricing_entry_id=' + input.entryId]) {
        assert.deepEqual(await (await http(path + duplicate)).json(), guest);
        await tracking.flush();
        assert.equal(events.length, before);
      }
    } finally { tracking.close(); }
  });
});

const minute = 60_000, day = 86_400_000;
const start = YEAR_END_ENDS_AT;
const build = 'a'.repeat(40);
const iso = (time: number) => new Date(time).toISOString();

function signedConfigFixture() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const fields = {
    experiment_id: 'opengame_pricing_first_v1', phase: 'aa', allowed_commits: [build],
    enrollment_start_at: iso(start), enrollment_end_at: iso(start + 7 * day),
    observation_end_at: iso(start + 14 * day + 15 * minute),
    rollout_basis_points: 10_000, generation: 2, revision: 2,
    issued_at: iso(start), expires_at: iso(start + 5 * minute),
  };
  function signed(patch: Record<string, unknown> = {}, signer = privateKey) {
    const payload = Buffer.from(JSON.stringify({ ...fields, ...patch }));
    return JSON.stringify({ payload: payload.toString('base64url'), signature: sign(null, payload, signer).toString('base64url') });
  }
  const initialOff = signed({ phase: 'off', generation: 1, revision: 1, allowed_commits: [], rollout_basis_points: 0,
    issued_at: iso(start - 5 * minute), expires_at: iso(start) });
  const nextRun = signed({ generation: 3, revision: 4, enrollment_start_at: iso(start + day),
    enrollment_end_at: iso(start + 8 * day), observation_end_at: iso(start + 15 * day + 15 * minute),
    issued_at: iso(start + day), expires_at: iso(start + day + 5 * minute) });
  return { publicKey, signed, initialOff, nextRun, fields };
}

function configResponse(body: string, correctedAt = start, age = 0, url = pricingConfigUrl) {
  const response = new Response(body, { headers: {
    Date: new Date(correctedAt - age * 1000).toUTCString(), Age: String(age), 'Content-Type': 'application/json',
  } });
  Object.defineProperty(response, 'url', { value: url });
  return response;
}

async function rolloutFixture(commit: string | undefined = build) {
  const signed = signedConfigFixture(), directory = await mkdtemp(join(tmpdir(), 'pricing-rollout-test-'));
  let wall = start, mono = 0, enabled = true, requests = 0;
  let response = () => configResponse(signed.signed(), wall);
  const options = { directory, url: pricingConfigUrl, key: signed.publicKey, commit,
    enabled: () => enabled, now: () => ({ wall, mono }),
    fetcher: (async (url, init) => {
      requests++;
      assert.equal(url, pricingConfigUrl);
      assert.equal(init?.redirect, 'error');
      assert.equal(init?.credentials, 'omit');
      assert.equal(init?.cache, 'no-store');
      assert.ok(init?.signal);
      return response();
    }) as typeof fetch,
  };
  const controllers: PricingRollout[] = [];
  const create = (override: Partial<typeof options> = {}) => {
    const controller = new PricingRollout({ ...options, ...override });
    controllers.push(controller); return controller;
  };
  const controller = create();
  const decision = (ctrl = controller, identity = device(1), occurredAt = wall) => ctrl.decision(ctrl.snapshot(), occurredAt, identity);
  return { ...signed, directory, controller, create, decision,
    time: () => ({ wall, mono }), requests: () => requests,
    advance: (deltaWall: number, deltaMono = deltaWall) => { wall += deltaWall; mono += deltaMono; },
    serve: (body: string, age = 0, url = pricingConfigUrl) => { response = () => configResponse(body, wall, age, url); },
    mockResponse: (next: () => Response) => { response = next; },
    enable: (value: boolean) => { enabled = value; },
    close: async () => { controllers.forEach(ctrl => ctrl.stop()); await rm(directory, { recursive: true, force: true }); },
  };
}

test('the actual entry tracker uses a signed lease at read time, never retroactively enrolls, and rechecks stop before emitting', async t => {
  for (const [key, value] of Object.entries({
    OPENMOTION_PRODUCT: 'opengame', MOTION_DEPLOYMENT_MODE: 'local', OPENMOTION_DEPLOYMENT_MODE: 'local', OPENGAME_PRICING_AA_ENABLED: '1',
  })) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
  const f = await rolloutFixture(); t.after(f.close);
  const events: PendingEvent[] = [];
  const tracking = createTracker({ registry: omEvents, entrypoint: 'mcp', enabled: true,
    flushIntervalMs: 0, send: async batch => { events.push(...batch); return 'accepted'; } });
  t.after(() => tracking.close());
  const barrier = Promise.withResolvers<DeviceIdentity>();
  const track = createPricingEntryTracker({ controller: () => f.controller, now: () => new Date(f.time().wall), device: () => barrier.promise });
  const params = new URLSearchParams({ pricing_entry_id: input.entryId, pricing_hook_id: input.hookId,
    pricing_surface: 'header', pricing_campaign_state: 'inactive' });
  const entry = (dnt = false) => track(tracking, 'signed-out', params, dnt, 'local', f.directory);
  await entry(true);
  tracking.setEnabled(false); await entry(); tracking.setEnabled(true);
  assert.equal(f.requests(), 0);
  const first = entry();
  await f.controller.refresh(); // The signed lease arrives after the authoritative read.
  barrier.resolve(device(1)); await first; await tracking.flush();
  assert.equal(events[0].properties.experiment_phase, 'baseline');
  assert.equal(events[0].properties.pricing_rollout_state, 'config_unavailable');
  params.set('pricing_surface', 'sidebar');
  await entry(); await tracking.flush();
  assert.equal(events[1].properties.experiment_phase, 'aa');
  assert.equal(events[1].properties.experiment_arm, pricingExperimentArm(device(1)));
  assert.equal(events[1].properties.pricing_rollout_revision, 2);
  const decision = f.controller.decision.bind(f.controller);
  const stopBeforeEmit = t.mock.method(f.controller, 'decision', async (...args: Parameters<PricingRollout['decision']>) => {
    const enrollment = await decision(...args);
    assert.equal(enrollment.state, 'assigned');
    f.serve(f.signed({ phase: 'off', revision: 3 })); await f.controller.refresh();
    return enrollment;
  });
  await entry();
  stopBeforeEmit.mock.restore();
  await entry(); await tracking.flush();
  assert.equal(events[2].properties.experiment_phase, 'baseline');
  assert.equal(events[2].properties.pricing_rollout_state, 'config_unavailable');
  assert.equal(events[3].properties.pricing_rollout_state, 'remote_off');
  assert.equal(events[3].properties.experiment_phase, 'baseline');
  assert.equal(events.length, 4);
});

test('authenticates only the closed signed config document with exact windows, versions and bounded lease', () => {
  const f = signedConfigFixture(), valid = f.signed();
  assert.equal(pricingConfigPublicKey.asymmetricKeyType, 'ed25519');
  assert.equal(pricingConfigUrl, 'https://releases.open-design.ai/open-game/pricing-experiment/v1/config.json');
  assert.equal(authenticateConfig(valid, f.publicKey).fields.phase, 'aa');
  assert.equal(authenticateConfig(f.initialOff, f.publicKey).fields.phase, 'off');
  const foreign = generateKeyPairSync('ed25519');
  for (const value of [
    f.signed({}, foreign.privateKey), f.signed({ phase: 'ab' }), f.signed({ rollout_basis_points: 10_001 }),
    f.signed({ generation: -1 }), f.signed({ revision: 86_400_001 }), f.signed({ allowed_commits: ['unknown'] }),
    f.signed({ allowed_commits: [build, build] }), f.signed({ url: 'https://example.invalid' }),
    f.signed({ expires_at: iso(start + 6 * minute) }), f.signed({ enrollment_start_at: iso(start - 1) }),
    f.signed({ observation_end_at: iso(start + 7 * day) }),
    valid.replace('"payload":', '"payload":"bad","payload":'), valid.replace('"signature":', '"signature":"bad","signature":'),
  ]) assert.throws(() => authenticateConfig(value, f.publicKey));
  assert.throws(() => authenticateConfig(valid, pricingConfigPublicKey));
});

test('starts off, authenticates stale off without permanently locking a newer run, and persists current off across restart', async t => {
  const f = await rolloutFixture(); t.after(f.close);
  assert.equal((await f.decision()).state, 'config_unavailable');
  f.serve(f.initialOff);
  await f.controller.refresh();
  assert.deepEqual(await f.decision(), { state: 'remote_off', revision: 1, generation: 1 });
  const watermark = join(f.directory, 'tracking/pricing-rollout-state.json');
  await utimes(watermark, 1, 1);
  const offMtime = (await stat(watermark)).mtimeMs;
  await f.controller.refresh();
  assert.equal((await stat(watermark)).mtimeMs, offMtime, 'Unchanged durable off must not rewrite the state');
  f.serve(f.signed()); await f.controller.refresh();
  assert.deepEqual(await f.decision(), { state: 'assigned', revision: 2, generation: 2 });
  const active = f.controller.snapshot();
  for (const stale of [f.initialOff, f.signed({ phase: 'off', revision: 1 })]) {
    f.serve(stale); await f.controller.refresh();
    assert.equal((await f.decision()).state, 'remote_off');
    assert.equal(f.controller.stillCurrent(active), false);
    f.serve(f.signed()); await f.controller.refresh();
    assert.equal((await f.decision()).state, 'assigned');
  }
  // Valid same-revision off wins even with no Date/Age and future expiry.
  const off = f.signed({ phase: 'off', issued_at: iso(start + day), expires_at: iso(start + 2 * day) });
  f.mockResponse(() => {
    const response = new Response(off); Object.defineProperty(response, 'url', { value: pricingConfigUrl }); return response;
  });
  await f.controller.refresh();
  assert.equal((await f.decision()).state, 'remote_off');
  const restarted = f.create();
  assert.equal((await f.decision(restarted)).state, 'config_unavailable');
  f.serve(f.signed()); await restarted.refresh();
  assert.equal((await f.decision(restarted)).state, 'config_unavailable');
  f.serve(f.signed({ revision: 3 })); await restarted.refresh();
  assert.equal((await f.decision(restarted)).state, 'config_unavailable');
  f.advance(day); f.serve(f.nextRun); await restarted.refresh();
  assert.equal((await f.decision(restarted)).state, 'assigned');
});

test('an authentic off already in flight stays durable after stop without retaining diagnostic metadata', async t => {
  const f = await rolloutFixture(); t.after(f.close);
  const response = Promise.withResolvers<Response>();
  const controller = f.create({ fetcher: (() => response.promise) as typeof fetch });
  const pending = controller.refresh();
  controller.stop();
  response.resolve(configResponse(f.signed({ phase: 'off', revision: 3 }), f.time().wall));
  await pending;
  assert.deepEqual(await f.decision(controller), { state: 'config_unavailable' });
  await f.controller.refresh();
  assert.equal((await f.decision()).state, 'config_unavailable', 'Old AA cannot replace the durable stop');
});

test('serializes parallel state writes and rejects a sibling process lease after durable emergency off', async t => {
  const f = await rolloutFixture(); t.after(f.close);
  const second = f.create();
  await Promise.all([f.controller.refresh(), second.refresh()]);
  assert.equal((await f.decision()).state, 'assigned');
  assert.equal((await f.decision(second)).state, 'assigned');
  const old = second.snapshot();
  f.serve(f.signed({ phase: 'off', generation: 3, revision: 3 })); await f.controller.refresh();
  assert.equal((await f.decision()).state, 'remote_off');
  assert.equal((await second.decision(old, start, device(1))).state, 'config_unavailable');
  f.serve(f.signed()); await second.refresh();
  assert.equal((await f.decision(second)).state, 'config_unavailable');
  const persisted = JSON.parse(await readFile(join(f.directory, 'tracking/pricing-rollout-state.json'), 'utf8'));
  assert.equal(persisted.stoppedGeneration, 3);
});

test('freezes rollout percentage, versions and start per generation; only a greater revision can extend approved windows', async t => {
  const f = await rolloutFixture(); t.after(f.close);
  await f.controller.refresh();
  for (const change of [
    { rollout_basis_points: 1 }, { revision: 3, rollout_basis_points: 1 },
    { revision: 3, allowed_commits: ['b'.repeat(40)] },
    { revision: 3, enrollment_start_at: iso(start + minute) },
    { revision: 3, enrollment_end_at: iso(start + 6 * day) },
  ]) {
    f.serve(f.signed(change)); await f.controller.refresh();
    assert.equal((await f.decision()).state, 'config_unavailable');
    f.serve(f.signed()); await f.controller.refresh();
    assert.equal((await f.decision()).state, 'assigned');
  }
  f.serve(f.signed({ revision: 3, enrollment_end_at: iso(start + 8 * day), observation_end_at: iso(start + 15 * day + 15 * minute) }));
  await f.controller.refresh();
  assert.equal((await f.decision()).revision, 3);
  f.serve(f.signed()); await f.controller.refresh();
  assert.equal((await f.decision()).state, 'config_unavailable');
});

test('polls online within the stop SLA and fails closed immediately on a failed refresh or opt-out', async t => {
  const f = await rolloutFixture(); t.after(f.close);
  await f.controller.refresh();
  assert.equal(f.requests(), 1);
  f.serve(f.signed({ phase: 'off', revision: 3 }));
  for (let i = 0; i < 55; i++) { f.advance(1000); f.controller.tick(); }
  await f.controller.refresh();
  assert.equal((await f.decision()).state, 'remote_off');
  assert.equal(f.requests(), 2);
  const fresh = await rolloutFixture(); t.after(fresh.close);
  await fresh.controller.refresh();
  const snapshot = fresh.controller.snapshot();
  fresh.mockResponse(() => { throw new Error('simulated timeout'); });
  await fresh.controller.refresh();
  assert.equal((await fresh.decision()).state, 'config_unavailable');
  assert.equal(fresh.controller.stillCurrent(snapshot), false);
  fresh.serve(fresh.signed()); await fresh.controller.refresh();
  fresh.enable(false); fresh.controller.tick();
  const requests = fresh.requests();
  await fresh.controller.refresh();
  assert.equal(fresh.requests(), requests);
  assert.equal((await fresh.decision()).state, 'config_unavailable');
});

test('bounds absolute and monotonic expiry, refuses skew, and revalidates after sleep or rollback without extending a revision', async t => {
  const f = await rolloutFixture(); t.after(f.close);
  await f.controller.refresh();
  assert.ok(f.controller.snapshot().lease);
  for (let i = 0; i < 50; i++) { f.advance(1000); f.controller.tick(); }
  f.advance(-30_000, 1000);
  assert.equal(f.controller.snapshot().state, 'config_unavailable');
  f.serve(f.signed()); await f.controller.refresh();
  assert.equal(f.controller.snapshot().lease?.deadline, 5 * minute);
  f.advance(60_000, 0); // system suspension pauses the process clock
  assert.equal(f.controller.snapshot().state, 'config_unavailable');
  f.serve(f.signed()); await f.controller.refresh();
  assert.ok(f.controller.snapshot().lease);
  f.advance(6000); // event-loop suspension when both clocks advance
  assert.equal(f.controller.snapshot().state, 'config_unavailable');
  f.mockResponse(() => configResponse(f.signed(), f.time().wall + 2 * minute));
  await f.controller.refresh();
  assert.equal(f.controller.snapshot().state, 'config_unavailable');
  f.advance(5 * minute);
  f.serve(f.signed(), 300); await f.controller.refresh();
  assert.equal((await f.decision()).state, 'config_unavailable');
});

test('rejects wrong origins, oversized bodies, invalid signatures and corrupted persistent watermarks', async t => {
  const f = await rolloutFixture(); t.after(f.close);
  await f.controller.refresh();
  assert.equal((await f.decision()).state, 'assigned');
  const invalid = f.signed({}, generateKeyPairSync('ed25519').privateKey);
  for (const bad of [invalid, 'not-json', 'a'.repeat(9000)]) {
    f.serve(bad); await f.controller.refresh();
    assert.equal((await f.decision()).state, 'config_unavailable');
  }
  f.serve(f.signed(), 0, 'https://example.invalid/config.json'); await f.controller.refresh();
  assert.equal((await f.decision()).state, 'config_unavailable');
  for (const invalidClock of [
    () => configResponse(f.signed({ issued_at: iso(start + minute), expires_at: iso(start + 5 * minute) })),
    () => { const response = configResponse(f.signed()); response.headers.delete('Date'); return response; },
    () => { const response = configResponse(f.signed()); response.headers.set('Age', '-1'); return response; },
  ]) {
    f.mockResponse(invalidClock); await f.controller.refresh();
    assert.equal((await f.decision()).state, 'config_unavailable');
  }
  f.serve(f.signed()); await f.controller.refresh();
  assert.equal((await f.decision()).state, 'assigned');
  await writeFile(join(f.directory, 'tracking/pricing-rollout-state.json'), '{corrupt');
  assert.equal((await f.decision()).state, 'config_unavailable');
  await f.controller.refresh();
  assert.equal((await f.decision()).state, 'config_unavailable');
});

test('uses a separate stable rollout hash and exact installed build; retains labels only through observation', async t => {
  const f = await rolloutFixture(); t.after(f.close);
  await f.controller.refresh();
  assert.equal((await f.decision()).state, 'assigned');
  assert.equal((await f.decision(f.controller, unknownDevice)).state, 'device_unknown');
  assert.equal((await f.decision(f.controller, device(1), start - 1)).state, 'before_window');
  for (const [commit, state] of [['b'.repeat(40), 'version_excluded'], ['aaaaaaa', 'version_unknown']] as const) {
    const ctrl = f.create({ commit }); await ctrl.refresh();
    assert.equal((await f.decision(ctrl)).state, state);
  }
  const cohort = Array.from({ length: 1000 }, (_, i) => selected(device(i).device_id, 2500));
  assert.ok(cohort.filter(Boolean).length > 200 && cohort.filter(Boolean).length < 300);
  assert.deepEqual(cohort, Array.from({ length: 1000 }, (_, i) => selected(device(i).device_id, 2500)));
  assert.equal(selected(device(1).device_id, 0), false);
  assert.equal(selected(device(1).device_id, 10_000), true);
  const none = await rolloutFixture(); t.after(none.close);
  none.serve(none.signed({ rollout_basis_points: 0 })); await none.controller.refresh();
  assert.equal((await none.decision()).state, 'out_of_rollout');
  f.advance(7 * day); f.serve(f.signed({ revision: 3, issued_at: iso(start + 7 * day), expires_at: iso(start + 7 * day + 5 * minute) }));
  await f.controller.refresh();
  assert.equal((await f.decision()).state, 'assigned');
  const observed = start + 14 * day + 15 * minute;
  f.advance(observed - f.time().wall);
  f.serve(f.signed({ revision: 4, issued_at: iso(observed), expires_at: iso(observed + 5 * minute) }));
  await f.controller.refresh();
  assert.equal((await f.decision()).state, 'after_window');
  // Source and packaged builds use the existing precise build metadata reader, not package.json version.
  const packaged = await mkdtemp(join(tmpdir(), 'pricing-build-fixture-')); t.after(() => rm(packaged, { recursive: true, force: true }));
  const { mkdir } = await import('node:fs/promises');
  await mkdir(join(packaged, 'shared'));
  await writeFile(join(packaged, 'shared/build-info.json'), JSON.stringify({ commit: build }));
  assert.equal(resolveFullAppCommit({ rootDir: packaged }), build);
});
