import { verify, createHash, type KeyObject } from 'node:crypto';

import { pricingExperimentId as id } from './pricing-experiment.ts';
import { YEAR_END_ENDS_AT as minStart } from './year-end-campaign.ts';
const followupMs = 7 * 86_400_000 + 15 * 60_000;
export const leaseLimitMs = 300_000;
const keys = ['experiment_id', 'phase', 'allowed_commits', 'enrollment_start_at', 'enrollment_end_at',
  'observation_end_at', 'rollout_basis_points', 'generation', 'revision', 'issued_at', 'expires_at'] as const;
type Payload = { experiment_id: typeof id; phase: 'off' | 'aa'; allowed_commits: string[];
  enrollment_start_at: string; enrollment_end_at: string; observation_end_at: string;
  rollout_basis_points: number; generation: number; revision: number; issued_at: string; expires_at: string };
export type Config = { payload: string; fields: Payload; start: number; end: number; observe: number; issued: number; expires: number };
export type Watermark = { config: Config; stoppedGeneration: number };
const positive = (n: unknown) => typeof n === 'number' && Number.isSafeInteger(n) && n > 0 && n <= 86_400_000;
const timestamp = (s: unknown) => typeof s === 'string' && Number.isFinite(Date.parse(s)) && new Date(s).toISOString() === s;
function objectWithKeys(value: unknown, required: readonly string[]): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === required.length && required.every(k => Object.hasOwn(value, k));
}
function decode(value: unknown): Buffer {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+$/.test(value)) throw new Error('encoding');
  const bytes = Buffer.from(value, 'base64url');
  if (bytes.toString('base64url') !== value) throw new Error('encoding');
  return bytes;
}
function parsePayload(payload: string): Config {
  const bytes = decode(payload);
  if (bytes.length > 8192) throw new Error('size');
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  const p: unknown = JSON.parse(text);
  if (JSON.stringify(p) !== text || !objectWithKeys(p, keys)
      || p.experiment_id !== id || (p.phase !== 'aa' && p.phase !== 'off')
      || !positive(p.generation) || !positive(p.revision)
      || typeof p.rollout_basis_points !== 'number' || !Number.isInteger(p.rollout_basis_points)
      || p.rollout_basis_points < 0 || p.rollout_basis_points > 10_000
      || !Array.isArray(p.allowed_commits) || p.allowed_commits.length > 32
      || p.allowed_commits.some(x => typeof x !== 'string' || !/^[a-f0-9]{40}$/.test(x))
      || new Set(p.allowed_commits).size !== p.allowed_commits.length
      || !['enrollment_start_at', 'enrollment_end_at', 'observation_end_at', 'issued_at', 'expires_at'].every(k => timestamp(p[k]))) throw new Error('schema');
  const fields = p as Payload;
  const [start, end, observe, issued, expires] = [fields.enrollment_start_at, fields.enrollment_end_at, fields.observation_end_at, fields.issued_at, fields.expires_at].map(Date.parse);
  if (start < minStart || start >= end || observe < end + followupMs || issued >= expires
      || (fields.phase === 'aa' && (!fields.allowed_commits.length || fields.generation < 2 || fields.revision < 2 || expires - issued > leaseLimitMs))) throw new Error('window');
  return { payload, fields, start, end, observe, issued, expires };
}
export function authenticateConfig(text: string, key: KeyObject): Config {
  if (Buffer.byteLength(text) > 8192) throw new Error('size');
  const envelope: unknown = JSON.parse(text);
  if (JSON.stringify(envelope) !== text.trim() || !objectWithKeys(envelope, ['payload', 'signature'])
      || typeof envelope.payload !== 'string') throw new Error('envelope');
  const bytes = decode(envelope.payload), sig = decode(envelope.signature);
  if (key.asymmetricKeyType !== 'ed25519' || sig.length !== 64 || !verify(null, bytes, key, sig)) throw new Error('signature');
  return parsePayload(envelope.payload);
}
export function encodeWatermark(state: Watermark): string {
  return JSON.stringify({ payload: state.config.payload, stoppedGeneration: state.stoppedGeneration });
}
export function decodeWatermark(text: string): Watermark {
  if (Buffer.byteLength(text) > 8192) throw new Error('state size');
  const value: unknown = JSON.parse(text);
  if (JSON.stringify(value) !== text || !objectWithKeys(value, ['payload', 'stoppedGeneration']) || typeof value.payload !== 'string'
      || typeof value.stoppedGeneration !== 'number' || !Number.isSafeInteger(value.stoppedGeneration) || value.stoppedGeneration < 0) throw new Error('state');
  const config = parsePayload(value.payload), stoppedGeneration = value.stoppedGeneration;
  if (config.fields.phase === 'off' ? stoppedGeneration !== config.fields.generation : stoppedGeneration >= config.fields.generation) throw new Error('watermark');
  return { config, stoppedGeneration };
}
export function advance(previous: Watermark | undefined, config: Config): { state: Watermark | undefined; admit: boolean } {
  const p = config.fields, prior = previous?.config.fields;
  if (p.phase === 'off') {
    if (prior && (p.generation < prior.generation || p.revision < prior.revision)) return { state: previous, admit: false };
    if (previous?.config.payload === config.payload && previous.stoppedGeneration === p.generation) return { state: previous, admit: false };
    return { state: { config, stoppedGeneration: p.generation }, admit: false };
  }
  if (previous && prior) {
    if (p.generation <= previous.stoppedGeneration || p.generation < prior.generation || p.revision < prior.revision) return { state: previous, admit: false };
    if (p.revision === prior.revision) return { state: previous, admit: config.payload === previous.config.payload };
    const commits = (v: string[]) => JSON.stringify([...v].sort());
    if (p.generation === prior.generation && (p.rollout_basis_points !== prior.rollout_basis_points || commits(p.allowed_commits) !== commits(prior.allowed_commits)
      || config.start !== previous.config.start || config.end < previous.config.end || config.observe < previous.config.observe))
      return { state: previous, admit: false };
  }
  return { state: { config, stoppedGeneration: previous?.stoppedGeneration ?? 0 }, admit: true };
}
export type Sample = { wall: number; mono: number };
export type Lease = { config: Config; initial: Sample; last: Sample; deadline: number };
export function newLease(config: Config, headers: Headers, now: Sample): Lease | undefined {
  const date = headers.get('Date'), age = headers.get('Age') ?? '0';
  if (!date || !/^\d+$/.test(age) || !Number.isSafeInteger(Number(age))) return undefined;
  const dateMs = Date.parse(date), server = dateMs + Number(age) * 1000, at = Math.max(server, now.wall);
  if (!Number.isFinite(dateMs) || new Date(dateMs).toUTCString() !== date || Math.abs(server - now.wall) > 60_000
    || config.fields.phase !== 'aa' || config.issued > server || config.expires <= at) return undefined;
  return { config, initial: now, last: now, deadline: now.mono + config.expires - at };
}
export function leaseValid(lease: Lease, now: Sample): boolean {
  return now.wall >= lease.last.wall && now.mono >= lease.last.mono
    && now.wall - lease.last.wall <= 5000 && now.mono - lease.last.mono <= 5000
    && Math.abs((now.wall - lease.initial.wall) - (now.mono - lease.initial.mono)) <= 1000
    && now.wall < lease.config.expires && now.mono < lease.deadline;
}
export function selected(deviceId: string, basisPoints: number): boolean {
  const bucket = createHash('sha256').update(id + '\0rollout\0' + deviceId).digest().readUInt32BE(0);
  return bucket / 0x100000000 * 10_000 < basisPoints;
}
