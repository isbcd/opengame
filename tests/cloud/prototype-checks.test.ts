import assert from 'node:assert/strict';
import { spawnSync, spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { once } from 'node:events';

const runner = join(import.meta.dirname, '../../gateway/cloud/pilot/prototype-checks.mjs');

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'checks-test-'));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  const options = { cwd: dir, env: { ...process.env, TMPDIR: dir } };
  function script(name: string, body: string) {
    writeFileSync(join(dir, name), body);
    return name;
  }
  function run(...args: string[]) {
    const result = spawnSync(process.execPath, [runner, ...args], { ...options, timeout: 12000, encoding: 'utf8' });
    assert.ifError(result.error);
    return result;
  }
  function records(stdout: string) {
    const file = stdout.split('\n')[0].replace(/^Stage log: /, '');
    assert.match(file, /results\.jsonl$/);
    return readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  }
  return { dir, options, script, run, records };
}

test('the first failure survives later successful stages and output truncation', t => {
  const { script, run, records } = fixture(t);
  const early = script('one.mjs', "console.error('reason');console.log('x'.repeat(100000));process.exitCode=7");
  const late = script('two.js', "console.log('FAIL is a UI label, not a process status')");
  const result = run(early, late);
  assert.equal(result.status, 7);
  assert.match(result.stdout, /reason/);
  assert.ok(result.stdout.length < 16000);
  const rows = records(result.stdout);
  assert.deepEqual(rows.map(row => row.status), ['started', 'failed', 'started', 'completed']);
  assert.equal(rows[1].exitCode, 7);
  assert.equal(rows[3].exitCode, 0);
  assert.equal(run(late).status, 0);
});

test('a hung stage times out without erasing earlier records or skipping independent work', t => {
  const { script, run, records } = fixture(t);
  const first = script('first.mjs', '');
  const hang = script('hang.cjs', 'setInterval(()=>{},5000)');
  const last = script('last.mjs', "console.log('still ran')");
  const result = run('--timeout', '1', first, hang, last);
  assert.equal(result.status, 124);
  const rows = records(result.stdout);
  assert.deepEqual(rows.map(row => row.status), ['started', 'completed', 'started', 'timed_out', 'started', 'completed']);
  assert.match(result.stdout, /still ran/);
  assert.equal(rows[3].exitCode, null);
});

test('paths are direct arguments, no shell or fabricated pass from missing scripts', t => {
  const { dir, script, run, records } = fixture(t);
  const name = script('a; touch INJECTED; b.mjs', 'console.log(process.cwd())');
  assert.equal(run(name).status, 0);
  assert.ok(!existsSync(join(dir, 'INJECTED')));
  for (const args of [[], ['--timeout', '0', name], ['--timeout', 'NaN', name], ['bad.sh'], ['missing.py']]) {
    assert.notEqual(run(...args).status, 0);
  }
  const failing = script('signal.mjs', "process.kill(process.pid, 'SIGTERM')");
  const result = run(failing);
  assert.equal(result.status, 143);
  assert.equal(records(result.stdout)[1].signal, 'SIGTERM');
});

test('cancellation records the interruption and does not start a later flow', { timeout: 10000 }, async t => {
  const { dir, options, script, records } = fixture(t);
  const hang = script('hang.js', "require('fs').writeFileSync('ready','');setInterval(()=>{},5000)");
  const other = script('later.js', "require('fs').writeFileSync('ran','')");
  const child = spawn(process.execPath, [runner, hang, other], options);
  const ended = once(child, 'close');
  let stdout = '';
  child.stdout.on('data', data => { stdout += data; });
  t.after(() => { if (child.exitCode == null) child.kill('SIGTERM'); });
  for (let i = 0; i < 150 && !existsSync(join(dir, 'ready')); i++) await new Promise(resolve => setTimeout(resolve, 30));
  assert.ok(existsSync(join(dir, 'ready')));
  assert.equal(records(stdout)[0].status, 'started');
  child.kill('SIGTERM');
  assert.equal((await ended)[0], 143);
  assert.deepEqual(records(stdout).map(row => row.status), ['started', 'cancelled', 'not_run']);
  assert.ok(!existsSync(join(dir, 'ran')));
});

test('a descendant holding a pipe cannot stall subsequent stages or hide the log location', { timeout: 9000 }, t => {
  const { script, run, records } = fixture(t);
  const scriptWithOpenPipe = script('parent.mjs', `
    import { spawn } from 'node:child_process';
    spawn(process.execPath, ['-e', 'setTimeout(() => {}, 4500)'],
      { detached: true, stdio: ['ignore', 'inherit', 'inherit'] }).unref();
    process.exitCode = 4;
  `);
  const next = script('next.mjs', 'console.log("X".repeat(80000))');
  const result = run(scriptWithOpenPipe, next);
  assert.equal(result.status, 4);
  const rows = records(result.stdout);
  assert.equal(rows[1].outputIncomplete, true);
  assert.equal(rows[3].status, 'completed');
  assert.ok(result.stdout.trimEnd().endsWith(result.stdout.split('\n')[0]));
});

test('the batch deadline preserves a partial result and identifies unstarted stages', t => {
  const { script, run, records } = fixture(t);
  const hung = script('hung.js', 'setInterval(() => {}, 5000)');
  const late = script('later.js', 'process.exitCode=1');
  const result = run('--budget', '1', hung, late);
  assert.equal(result.status, 124);
  assert.deepEqual(records(result.stdout).map(row => row.status), ['started', 'timed_out', 'not_run']);
});

test('a failed Python script retains its exit even when a successful status label follows', t => {
  const { script, run, records } = fixture(t);
  const flow = script('flow.py', 'print("done")\nraise RuntimeError("check interrupted")');
  const next = script('next.cjs', "console.log('done')");
  const result = run(flow, next);
  const rows = records(result.stdout);
  // A sandbox without Python should surface an explicit launch error.
  assert.ok(result.status === 1 || result.status === 125);
  assert.equal(rows[1].status, result.status === 1 ? 'failed' : 'launch_error');
  assert.equal(rows[3].status, 'completed');
});
