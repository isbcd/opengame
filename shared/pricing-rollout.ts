import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createPublicKey, randomUUID, type KeyObject } from 'node:crypto';
import path from 'node:path';
import { withProcessLock } from './process-lock.ts';
import { advance, authenticateConfig, decodeWatermark, encodeWatermark, leaseValid, newLease, selected, type Config, type Lease, type Sample, type Watermark } from './pricing-rollout-contract.ts';

import { resolveFullAppCommit } from './build-info.ts';
import type { PricingRolloutState } from './pricing-experiment.ts';

export const pricingConfigUrl = 'https://releases.open-design.ai/open-game/pricing-experiment/v1/config.json';
// Owner-controlled signer. Never load a verification key or config URL from environment or remote data.
export const pricingConfigPublicKey = createPublicKey(`-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAYexIEn8AAMaIjGwMS7MTOlmfT36kLj41z0Hl0W4t5GY=
-----END PUBLIC KEY-----`);
const runningCommit = resolveFullAppCommit();

export type RolloutDecision = { state: PricingRolloutState; revision?: number; generation?: number };
type Snapshot = { lease?: Lease; config?: Config; state: 'config_unavailable' | 'remote_off' | 'available' };
type Options = { directory: string; url: string; key: KeyObject; commit?: string; enabled: () => boolean;
  now?: () => Sample; fetcher?: typeof fetch };
const info = (state: PricingRolloutState, config?: Config): RolloutDecision => ({
  state, ...(config ? { generation: config.fields.generation, revision: config.fields.revision } : {}),
});
async function boundedBody(response: Response): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error('empty response');
  const parts: Buffer[] = []; let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 8192) throw new Error('oversized response');
      parts.push(Buffer.from(value));
    }
    return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(parts));
  } finally { await reader.cancel().catch(() => {}); }
}

export class PricingRollout {
  private snapshotValue: Snapshot = { state: 'config_unavailable' };
  private deadline?: { payload: string; time: number };
  private timer?: ReturnType<typeof setInterval>;
  private pending?: Promise<void>;
  private nextPoll = 0;
  private epoch = 0;
  private readonly file: string;
  private readonly now: () => Sample;
  private readonly options: Options;
  constructor(options: Options) {
    this.options = options;
    this.file = path.join(options.directory, 'tracking', 'pricing-rollout-state.json');
    this.now = options.now ?? (() => ({ wall: Date.now(), mono: performance.now() }));
  }
  private clear(state: Snapshot['state'] = 'config_unavailable', config?: Config) {
    this.snapshotValue = { state, config };
  }
  stop() {
    this.epoch++;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined; this.nextPoll = 0; this.clear();
  }
  private async readState(): Promise<Watermark | undefined> {
    try { return decodeWatermark(await readFile(this.file, 'utf8')); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; }
  }
  private async writeState(state: Watermark) {
    const temporary = this.file + '.' + randomUUID() + '.tmp';
    try {
      await writeFile(temporary, encodeWatermark(state), { mode: 0o600, flag: 'wx' });
      await rename(temporary, this.file);
    } finally { await rm(temporary, { force: true }); }
  }
  private async authorize(config: Config): Promise<boolean> {
    await mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 });
    return withProcessLock(this.file + '.lock', async () => {
      const previous = await this.readState(), next = advance(previous, config);
      // Repeated AA revisions must still demonstrate that the durable stop state is writable.
      // An unchanged, already durable off does not need to rewrite the watermark.
      if (next.state && (next.state !== previous || next.admit)) await this.writeState(next.state);
      return next.admit;
    }, 1000);
  }
  refresh(): Promise<void> {
    if (this.pending) return this.pending;
    if (!this.options.enabled()) { this.stop(); return Promise.resolve(); }
    const epoch = this.epoch;
    this.nextPoll = this.now().mono + 55_000;
    this.pending = (async () => {
      try {
        const response = await (this.options.fetcher ?? fetch)(this.options.url, {
          redirect: 'error', cache: 'no-store', credentials: 'omit', referrerPolicy: 'no-referrer', signal: AbortSignal.timeout(5000),
        });
        if (response.status !== 200 || response.url !== this.options.url || response.redirected) throw new Error('origin');
        const config = authenticateConfig(await boundedBody(response), this.options.key);
        if (config.fields.phase === 'off') {
          // Authentic off takes effect before clock checks or durable state I/O.
          if (epoch === this.epoch && this.options.enabled()) this.clear('remote_off', config);
          else this.clear();
          await this.authorize(config);
          return;
        }
        if (epoch !== this.epoch || !this.options.enabled()) return;
        const lease = newLease(config, response.headers, this.now());
        if (!lease) throw new Error('expired');
        // A repeated revision must not extend its prior monotonic deadline after clock rollback.
        if (this.deadline?.payload === config.payload) lease.deadline = Math.min(lease.deadline, this.deadline.time);
        if (!await this.authorize(config) || epoch !== this.epoch || !this.options.enabled() || !leaseValid(lease, this.now())) throw new Error('not admitted');
        this.deadline = { payload: config.payload, time: lease.deadline };
        this.snapshotValue = { state: 'available', config, lease };
      } catch { this.clear(); }
    })().finally(() => { this.pending = undefined; });
    return this.pending;
  }
  private checkLease(): void {
    const lease = this.snapshotValue.lease;
    if (lease && !leaseValid(lease, this.now())) { this.clear(); this.nextPoll = 0; }
  }
  tick() {
    if (!this.options.enabled()) { this.stop(); return; }
    this.checkLease();
    const now = this.now();
    if (this.snapshotValue.lease) this.snapshotValue.lease.last = now;
    if (now.mono >= this.nextPoll) void this.refresh();
  }
  start() {
    if (this.timer || !this.options.enabled()) return;
    this.timer = setInterval(() => this.tick(), 1000); this.timer.unref();
    this.tick();
  }
  snapshot(): Snapshot { this.checkLease(); return this.snapshotValue; }
  stillCurrent(snapshot: Snapshot): boolean {
    this.checkLease();
    return this.options.enabled() && Boolean(snapshot.lease) && this.snapshotValue === snapshot;
  }
  async decision(snapshot: Snapshot, occurredAt: number, device: { device_id: string; device_id_source: string }): Promise<RolloutDecision> {
    if (!snapshot.lease) return info(snapshot.state === 'remote_off' ? 'remote_off' : 'config_unavailable', snapshot.config);
    try {
      const stored = await this.readState();
      if (!this.stillCurrent(snapshot) || stored?.config.payload !== snapshot.lease.config.payload
          || stored.stoppedGeneration >= snapshot.lease.config.fields.generation) throw new Error('stale');
      const config = snapshot.lease.config, commit = this.options.commit;
      const status = !commit || !/^[a-f0-9]{40}$/.test(commit) ? 'version_unknown'
        : !config.fields.allowed_commits.includes(commit) ? 'version_excluded'
        : occurredAt < config.start ? 'before_window' : occurredAt >= config.observe ? 'after_window'
        : device.device_id_source !== 'platform' || !/^omd_[0-9a-f]{64}$/.test(device.device_id) ? 'device_unknown'
        : selected(device.device_id, config.fields.rollout_basis_points) ? 'assigned' : 'out_of_rollout';
      return info(status, config);
    } catch { if (this.snapshotValue === snapshot) this.clear(); return info('config_unavailable'); }
  }
}

export function localPricingRollout(directory: string, enabled: () => boolean): PricingRollout {
  return new PricingRollout({ directory, enabled, url: pricingConfigUrl, key: pricingConfigPublicKey, commit: runningCommit });
}
