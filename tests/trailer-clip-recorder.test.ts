// Trailer clips are recorded in one pass: JPEG screencast frames encoded straight to the clip's H.264 MP4.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { browserAutomation, browserExecutable } from '../browser.ts';
import { launchGameBrowser } from '../gateway/game-browser.ts';
import { framesOnGrid, muxTrailerClipAudio, startJpegClipRecording } from '../gateway/trailer-clip-recorder.ts';

const run = promisify(execFile);
const repoRoot = path.resolve(import.meta.dirname, '..');

test('frames fill a constant 30 fps grid however irregularly the browser sends them', () => {
  const start = 100;
  // Frames 1/30 s apart each take one slot; a frame that stayed up for 0.5 s takes 15.
  assert.equal(framesOnGrid(start, 100, 100 + 1 / 30, 30), 1);
  assert.equal(framesOnGrid(start, 100.2, 100.7, 30), 15);
  // Frames faster than the grid never stretch time: the total follows the clock, not the frame count.
  let total = 0;
  for (let i = 0; i < 120; i++) total += framesOnGrid(start, 100 + i / 120, 100 + (i + 1) / 120, 30);
  assert.equal(total, 30);
  assert.equal(framesOnGrid(start, 101, 101, 30), 0);
});

async function ffmpegAvailable() {
  // fail-open: a missing ffmpeg only means this machine cannot run the recording test.
  return run('ffmpeg', ['-version']).then(() => true, () => false);
}

async function probe(file: string) {
  const { stdout } = await run('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type,codec_name,width,height,r_frame_rate,pix_fmt,nb_frames:format=duration', '-of', 'json', file]);
  return JSON.parse(stdout) as { streams: Array<Record<string, string | number>>; format: { duration: string } };
}

test('a page is recorded into a 5-second 30 fps H.264 clip at the page size, and audio is added without re-encoding', async t => {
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
    const filter = `fps=30,scale=${viewport.width}:${viewport.height}:force_original_aspect_ratio=decrease,pad=${viewport.width}:${viewport.height}:(ow-iw)/2:(oh-ih)/2,tpad=stop_mode=clone:stop_duration=5`;
    const video = path.join(work, 'clip.mp4');
    const recorder = await startJpegClipRecording(page, { ffmpeg: 'ffmpeg', cwd: work, output: video, viewport, videoFilter: filter });
    await new Promise(resolve => setTimeout(resolve, 6000));
    const stopped = await recorder.stop();
    assert(stopped.captured > 10, `the browser sent frames (${stopped.captured})`);
    const info = await probe(video);
    assert.deepEqual(info.streams.map(stream => stream.codec_type), ['video'], 'no audio track without captured audio');
    const [stream] = info.streams;
    assert.equal(stream.codec_name, 'h264');
    assert.equal(stream.pix_fmt, 'yuv420p');
    assert.deepEqual([stream.width, stream.height], [1280, 720]);
    assert.equal(stream.r_frame_rate, '30/1');
    assert.equal(Number(stream.nb_frames), 150);
    assert(Math.abs(Number(info.format.duration) - 5) < 0.05, info.format.duration);

    // Audio is muxed onto the same video stream; the video is copied, not encoded again.
    const audio = path.join(work, 'audio.webm');
    await run('ffmpeg', ['-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=6', '-c:a', 'libopus', audio]);
    const withAudio = path.join(work, 'with-audio.mp4');
    const execute = async (command: string, args: string[], cwd: string) =>
      run(command, args, { cwd }).then(() => ({ code: 0, stderr: '' }), (error: { code?: number; stderr?: string }) => ({ code: error.code ?? 1, stderr: error.stderr ?? '' }));
    assert.equal(await muxTrailerClipAudio({ ffmpeg: 'ffmpeg', cwd: work, video, audio, output: withAudio, execute }), true);
    const muxed = await probe(withAudio);
    assert.deepEqual(muxed.streams.map(stream => `${stream.codec_type}:${stream.codec_name}`), ['video:h264', 'audio:aac']);
    assert.equal(muxed.streams[0].nb_frames, stream.nb_frames, 'the video frames are copied as they were');

    // Without usable audio the video itself becomes the clip.
    const silent = path.join(work, 'silent.mp4');
    assert.equal(await muxTrailerClipAudio({ ffmpeg: 'ffmpeg', cwd: work, video, audio: null, output: silent, execute }), false);
    assert((await stat(silent)).size > 0);
  } finally {
    await browser.close();
    await rm(work, { recursive: true, force: true });
  }
});
