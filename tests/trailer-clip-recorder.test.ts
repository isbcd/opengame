// Trailer clips are captured as JPEG screencast frames and encoded once to H.264 after the browser closed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { browserAutomation, browserExecutable } from '../browser.ts';
import { launchGameBrowser } from '../gateway/game-browser.ts';
import { encodeTrailerClip, frameConcatList, frameDurations, screencastVideoFilter, startJpegFrameCapture } from '../gateway/trailer-clip-recorder.ts';

const run = promisify(execFile);
const repoRoot = path.resolve(import.meta.dirname, '..');

test('each captured frame keeps its real on-screen time, the last one until capture stopped', () => {
  assert.deepEqual(frameDurations([10, 10.1, 10.5], 11).map(value => Number(value.toFixed(3))), [0.1, 0.4, 0.5]);
  // A last frame sent as capture stopped still shows for one 30 fps frame.
  assert.equal(Number(frameDurations([10, 11], 11)[1].toFixed(4)), Number((1 / 30).toFixed(4)));
  assert.equal(
    frameConcatList(['f-1.jpg', 'f-2.jpg'], [0.1, 0.4]),
    "ffconcat version 1.0\nfile 'f-1.jpg'\nduration 0.100000\nfile 'f-2.jpg'\nduration 0.400000\nfile 'f-2.jpg'\n",
  );
  assert.equal(screencastVideoFilter({ width: 720, height: 1280 }, 'fps=30'), "crop='min(720,iw)':'min(1280,ih)':0:0,pad=720:1280:0:0,fps=30");
});

async function ffmpegAvailable() {
  // fail-open: a missing ffmpeg only means this machine cannot run the recording test.
  return run('ffmpeg', ['-version']).then(() => true, () => false);
}

async function probe(file: string) {
  const { stdout } = await run('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type,codec_name,width,height,r_frame_rate,pix_fmt,nb_frames:format=duration', '-of', 'json', file]);
  return JSON.parse(stdout) as { streams: Array<Record<string, string | number>>; format: { duration: string } };
}

const execute = async (command: string, args: string[], cwd: string) =>
  run(command, args, { cwd }).then(() => ({ code: 0, stderr: '' }), (error: { code?: number; stderr?: string }) => ({ code: error.code ?? 1, stderr: error.stderr ?? '' }));

test('captured page frames encode to a 5-second 30 fps H.264 clip at the page size, with or without audio', async t => {
  // fail-open: a missing browser only means this machine cannot run the recording test.
  if (!await ffmpegAvailable() || !await browserExecutable().catch(() => undefined)) {
    t.skip('Local Chrome or ffmpeg is unavailable; no download attempted');
    return;
  }
  const work = await mkdtemp(path.join(tmpdir(), 'trailer-clip-'));
  const viewport = { width: 1280, height: 720, deviceScaleFactor: 1 };
  const browser = await launchGameBrowser(await browserAutomation(repoRoot), { executablePath: await browserExecutable(), userDataDir: path.join(work, 'profile'), defaultViewport: viewport });
  try {
    const page = await browser.newPage();
    await page.setContent('<body style="margin:0;background:#123"><div id="b" style="position:absolute;width:120px;height:120px;background:#fbbf24"></div><script>let x=0;setInterval(()=>{x=(x+16)%1100;b.style.left=x+"px";b.style.top=(100+x/4)+"px"},33)</script></body>');
    const frames = path.join(work, 'frames');
    await mkdir(frames);
    const capture = await startJpegFrameCapture(page, frames);
    await new Promise(resolve => setTimeout(resolve, 6000));
    const stopped = await capture.stop();
    await browser.close();
    assert(stopped.captured > 10, `the browser sent frames (${stopped.captured})`);
    const videoFilter = screencastVideoFilter(viewport, `fps=30,scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720:(ow-iw)/2:(oh-ih)/2,tpad=stop_mode=clone:stop_duration=5`);
    const clip = { relative: 'clip.mp4', target: path.join(work, 'clip.mp4'), dir: frames, input: stopped.input, videoFilter, audio: null, timing: {} };
    assert.equal(await encodeTrailerClip(clip, 'ffmpeg', work, execute), false);
    const info = await probe(clip.target);
    assert.deepEqual(info.streams.map(stream => stream.codec_type), ['video'], 'no audio track without captured audio');
    const [stream] = info.streams;
    assert.deepEqual([stream.codec_name, stream.pix_fmt, stream.width, stream.height, stream.r_frame_rate, Number(stream.nb_frames)], ['h264', 'yuv420p', 1280, 720, '30/1', 150]);
    assert(Math.abs(Number(info.format.duration) - 5) < 0.05, info.format.duration);

    // Captured audio is encoded with the video in the same pass.
    const audio = path.join(work, 'audio.webm');
    await run('ffmpeg', ['-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=6', '-c:a', 'libopus', audio]);
    const voiced = { ...clip, target: path.join(work, 'voiced.mp4'), audio };
    assert.equal(await encodeTrailerClip(voiced, 'ffmpeg', work, execute), true);
    assert.deepEqual((await probe(voiced.target)).streams.map(item => `${item.codec_type}:${item.codec_name}`), ['video:h264', 'audio:aac']);
    // Audio that cannot be encoded leaves the clip without it, as before.
    const broken = { ...clip, target: path.join(work, 'broken.mp4'), audio: path.join(work, 'missing.webm') };
    assert.equal(await encodeTrailerClip(broken, 'ffmpeg', work, execute), false);
  } finally {
    await browser.close();
    await rm(work, { recursive: true, force: true });
  }
});
