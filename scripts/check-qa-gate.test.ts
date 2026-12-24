import assert from 'node:assert/strict';
import test from 'node:test';
import { analyzeDiffTexts } from './check-qa-gate.ts';

test('blocks hardcoded campaign IDs, tooltip queueTip fallback, zero-discount, and gpt- prefix', () => {
  const numstat = [
    '35\t5\tstudio/src/components/pricing/year-end-modal.tsx',
    '10\t2\tstudio/src/lib/pricing-copy.ts',
  ].join('\n');
  const diff = [
    '+++ b/studio/src/components/pricing/year-end-modal.tsx',
    '+const active = items.find((i) => i.campaignId === "year_end_2026");',
    '+const tip = { tooltip: item.tooltip ?? plan?.campaignPerks?.queueTip };',
    '+const badge = pct !== undefined ? `${pct}%` : null;',
    '+const isSeries = modelId.startsWith("gpt-");',
  ].join('\n');

  const res = analyzeDiffTexts(numstat, diff);
  assert.equal(res.ok, false);
  const kinds = new Set(res.staticRiskHits.map((h) => h.kind));
  assert.ok(kinds.has('hardcoded_campaign_or_id'));
  assert.ok(kinds.has('tooltip_fallback_overlap_risk'));
  assert.ok(kinds.has('zero_discount_display_risk'));
  assert.ok(kinds.has('gpt_image_series_prefix_risk'));
  assert.equal(res.majorUiFilesGt20.length, 1);
  assert.equal(res.requiresUiVisualGate, true);
  assert.equal(res.requiresCmsAntiHardcodeGate, true);
});

test('blocks Linux Unix socket path length risk and emits anti-stub warning (anti-#1415)', () => {
  const numstat = [
    '42\t8\tsrc/workers/render-scratch.ts',
    '60\t0\tsrc/workers/render-scratch.test.ts',
  ].join('\n');
  const diff = [
    '+++ b/src/workers/render-scratch.ts',
    '+const scratchDir = mkdtemp(path.join(tmpdir(), `openmotion-render-attempt-${randomUUID()}`));',
    '+++ b/src/workers/render-scratch.test.ts',
    '+const fakeRenderer = vi.mock("./render", () => ({ exportVideo: async () => ({ ok: true }) }));',
  ].join('\n');

  const res = analyzeDiffTexts(numstat, diff);
  assert.equal(res.ok, false);
  assert.equal(res.requiresRealRuntimeGate, true);
  assert.equal(res.stubOnlyTestWarning, true);
  assert.equal(res.stubTestAudit.reason, 'stub_only_no_real_runtime_call');
  assert.ok(res.staticRiskHits.some((h) => h.kind === 'unix_socket_path_length_risk'));
});

test('passes when runtime boundary uses short socket path and real runtime test', () => {
  const numstat = [
    '12\t4\tsrc/workers/render-scratch.ts',
    '30\t0\tsrc/workers/render-scratch.test.ts',
  ].join('\n');
  const diff = [
    '+++ b/src/workers/render-scratch.ts',
    '+const userDataDir = mkdtemp("/tmp/og-");',
    '+++ b/src/workers/render-scratch.test.ts',
    '+const browser = await chromium.launch({ executablePath: findChrome(), args: ["--headless"] });',
  ].join('\n');

  const res = analyzeDiffTexts(numstat, diff, 'origin/main', { strictRuntime: true });
  assert.equal(res.ok, true);
  assert.equal(res.requiresRealRuntimeGate, true);
  assert.equal(res.stubOnlyTestWarning, false);
  assert.ok(res.stubTestAudit.realRuntimeHits >= 1);
});

test('ignores test fixtures, comment lines, and explicit qa-gate-ignore directives', () => {
  const numstat = [
    '25\t0\tstudio/src/components/pricing/pricing.test.ts',
    '6\t0\tstudio/src/components/pricing/banner.tsx',
  ].join('\n');
  const diff = [
    '+++ b/studio/src/components/pricing/pricing.test.ts',
    '+const fixture = items.find((i) => i.campaignId === "year_end_2026");',
    '+++ b/studio/src/components/pricing/banner.tsx',
    '+// example: campaignId === "year_end_2026"',
    '+const legacy = id === "year_end_2026"; // qa-gate-ignore: migration cleanup',
  ].join('\n');

  const res = analyzeDiffTexts(numstat, diff);
  assert.equal(res.ok, true);
  assert.equal(res.staticRiskHits.length, 0);
});

test('warns without failing default lint when stub-only runtime diff has no socket hazard, fails under strictRuntime', () => {
  const numstat = [
    '20\t2\tserver.ts',
    '40\t0\tserver.test.ts',
  ].join('\n');
  const diff = [
    '+++ b/server.ts',
    '+const child = spawn("ffmpeg", ["-version"]);',
    '+++ b/server.test.ts',
    '+const stubRun = vi.mock("./exec");',
  ].join('\n');

  const defaultRes = analyzeDiffTexts(numstat, diff);
  assert.equal(defaultRes.ok, true);
  assert.equal(defaultRes.stubOnlyTestWarning, true);
  assert.ok(defaultRes.warnings.some((w) => w.includes('RUNTIME-ANTI-STUB')));

  const strictRes = analyzeDiffTexts(numstat, diff, 'origin/main', { strictRuntime: true });
  assert.equal(strictRes.ok, false);
});
