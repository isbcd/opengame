// Standalone CLI for the Linux Pilot sandbox. No gateway process runs these scripts.
import { spawn } from 'node:child_process';
import { appendFileSync, mkdtempSync } from 'node:fs';
import { constants, tmpdir } from 'node:os';
import { extname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

const { values, positionals } = parseArgs({
  options: { timeout: { type: 'string', default: '60' }, budget: { type: 'string', default: '110' } },
  allowPositionals: true,
});
const seconds = Number(values.timeout);
const budget = Number(values.budget);
const files = positionals.map(file => resolve(file));
if (!files.length || !Number.isInteger(seconds) || seconds < 1 || seconds > 290
    || !Number.isInteger(budget) || budget < 1 || budget > 290
    || files.some(file => !['.js', '.mjs', '.cjs', '.py'].includes(extname(file)))) {
  console.error('Usage: node run.mjs [--timeout 1..290] [--budget 1..290] check.mjs [independent.py ...]');
  process.exit(2);
}

// Each invocation owns its log. A previous success cannot short-circuit a changed project.
const log = join(mkdtempSync(join(tmpdir(), 'prototype-checks-')), 'results.jsonl');
console.log('Stage log: ' + log);
function record(row, output = '') {
  const line = JSON.stringify(row);
  appendFileSync(log, line + '\n', { mode: 0o600 });
  if (output) console.log(output);
  console.log(line);
}

function tailOf(stream) {
  let tail = '';
  stream.setEncoding('utf8');
  stream.on('data', chunk => { tail = (tail + chunk).slice(-4096); });
  return () => tail;
}

let interrupted;
let active;
function stopGroup() {
  if (!active?.pid) return;
  // Signal only this group. Independently detached browsers need their own cleanup.
  try { process.kill(-active.pid, 'SIGKILL'); }
  catch (error) { if (error.code !== 'ESRCH') throw error; }
}
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
  process.on(signal, () => {
    interrupted = signal;
    stopGroup();
  });
}

async function run(file, timeoutMs) {
  const started = performance.now();
  record({ file, status: 'started', timeoutMs });
  // Use argv, never a shell string. Drain both pipes completely before displaying their tails.
  const command = extname(file) === '.py' ? 'python3' : process.execPath;
  const child = spawn(command, [file], { detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  active = child;
  const stdout = tailOf(child.stdout);
  const stderr = tailOf(child.stderr);
  let timedOut = false;
  let spawnError;
  let drainTimer;
  let outputIncomplete = false;
  const timer = setTimeout(() => {
    timedOut = true;
    stopGroup();
  }, timeoutMs);
  const [exitCode, signal] = await new Promise(resolve => {
    child.once('error', error => { spawnError = error.code; });
    child.once('exit', () => {
      clearTimeout(timer);
      stopGroup();
      active = undefined;
      // A detached grandchild can retain a pipe after the actual check has exited.
      drainTimer = setTimeout(() => {
        outputIncomplete = true;
        child.stdout.destroy();
        child.stderr.destroy();
      }, 500);
    });
    child.once('close', (code, signal) => resolve([code, signal]));
  });
  clearTimeout(timer);
  clearTimeout(drainTimer);
  active = undefined;
  // Completion is a process outcome. The check itself owns its assertions.
  let status = exitCode === 0 && !signal ? 'completed' : 'failed';
  let code = signal ? 128 + constants.signals[signal] : exitCode;
  if (spawnError) { status = 'launch_error'; code = 125; }
  if (timedOut) { status = 'timed_out'; code = 124; }
  if (interrupted) { status = 'cancelled'; code = 128 + constants.signals[interrupted]; }
  const row = {
    file, status, outputIncomplete, exitCode: spawnError ? null : exitCode, signal, spawnError,
    durationMs: Math.round(performance.now() - started),
  };
  const tail = [stdout(), stderr()].filter(Boolean).join('\n');
  record(row, tail);
  return code;
}

// Leave time to report unfinished stages before the outer command deadline.
const deadline = performance.now() + budget * 1000;
let failure = 0;
let failed = 0;
let skipped = 0;
for (const file of files) {
  const remaining = Math.floor(deadline - performance.now());
  if (interrupted || remaining <= 0) {
    skipped++;
    failure ||= 124;
    record({ file, status: 'not_run', reason: interrupted || 'budget' });
    continue;
  }
  const code = await run(file, Math.min(seconds * 1000, remaining));
  if (code) {
    failed++;
    failure ||= code;
  }
}
process.exitCode = interrupted ? 128 + constants.signals[interrupted] : failure;
console.log(JSON.stringify({ planned: files.length, failed, skipped, exitCode: process.exitCode }));
console.log('Stage log: ' + log);
