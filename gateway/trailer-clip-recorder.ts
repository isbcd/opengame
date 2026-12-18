import { spawn } from 'node:child_process';
import { rename } from 'node:fs/promises';
import type { CDPSession, Page } from 'puppeteer-core';

/** Frames per second of every recorded trailer clip. */
const TRAILER_CLIP_FPS = 30;
/** Seconds of gameplay each trailer clip keeps. */
const TRAILER_CLIP_SECONDS = 5;
/** JPEG quality of the captured page frames; high enough that the H.264 encode, not the capture, sets the quality. */
const FRAME_JPEG_QUALITY = 90;
/** How long the encoder may take to finish once capture stops. */
const ENCODER_DRAIN_TIMEOUT_MS = 60_000;

/** The H.264 output every trailer clip uses: the same arguments for the single-pass recorder and the frame fallback. */
function trailerClipVideoArgs(videoFilter: string): string[] {
  return ['-vf', videoFilter, '-t', String(TRAILER_CLIP_SECONDS), '-c:v', 'libx264', '-pix_fmt', 'yuv420p'];
}

/**
 * Emits enough copies of a frame to fill its time on a constant `fps` grid that starts at `start`, so a clip keeps
 * real time however irregularly the browser delivered frames (the same rule as puppeteer's screencast recorder).
 */
export function framesOnGrid(start: number, from: number, to: number, fps: number): number {
  return Math.max(0, Math.round((to - start) * fps) - Math.round((from - start) * fps));
}

export interface JpegClipRecording {
  /** Stops capturing, waits for the encoder and returns how many frames it received. Throws when encoding failed. */
  stop(): Promise<{ frames: number; captured: number }>;
}

/**
 * Records the page into an H.264 MP4 in one pass: the browser sends JPEG screencast frames, which one FFmpeg process
 * decodes and encodes straight to the clip's final format. This replaces PNG frames, a VP9 WebM intermediate and a
 * second decode and encode, which together took most of a clip's CPU on small workers.
 *
 * `videoFilter` is the clip's final scale/pad/tpad filter; frames are first cropped and padded to the page's native
 * size, as puppeteer's recorder did. The output has no audio; `muxTrailerClipAudio` adds captured audio afterwards.
 */
export async function startJpegClipRecording(page: Page, options: {
  ffmpeg: string;
  cwd: string;
  output: string;
  viewport: { width: number; height: number; deviceScaleFactor?: number };
  videoFilter: string;
}): Promise<JpegClipRecording> {
  const scale = options.viewport.deviceScaleFactor ?? 1;
  const width = Math.round(options.viewport.width * scale);
  const height = Math.round(options.viewport.height * scale);
  const filter = `crop='min(${width},iw)':'min(${height},ih)':0:0,pad=${width}:${height}:0:0,${options.videoFilter}`;
  const encoder = spawn(options.ffmpeg, [
    '-y', '-loglevel', 'error',
    '-f', 'image2pipe', '-c:v', 'mjpeg', '-framerate', String(TRAILER_CLIP_FPS), '-i', 'pipe:0',
    '-an', ...trailerClipVideoArgs(filter), '-movflags', '+faststart', options.output,
  ], { cwd: options.cwd, stdio: ['pipe', 'ignore', 'pipe'] });
  let stderr = '';
  encoder.stderr.on('data', chunk => { stderr = (stderr + String(chunk)).slice(-4000); });
  // The encoder exits by itself once it has the clip's seconds, and writes after that fail with EPIPE. Whether the
  // clip was made is decided by the encoder's exit status below.
  encoder.stdin.on('error', () => undefined);
  const exited = new Promise<number | null>(resolve => {
    encoder.once('close', code => resolve(code));
    encoder.once('error', error => { stderr += String(error); resolve(-1); });
  });
  let written = 0;
  let captured = 0;
  const write = (frame: Buffer, copies: number) => {
    for (let i = 0; i < copies && encoder.stdin.writable; i++) { encoder.stdin.write(frame); written++; }
  };

  let client: CDPSession;
  try {
    client = await page.createCDPSession();
  } catch (error) {
    encoder.kill('SIGKILL');
    throw error;
  }
  let start: number | undefined;
  let last: { frame: Buffer; at: number } | undefined;
  client.on('Page.screencastFrame', event => {
    void client.send('Page.screencastFrameAck', { sessionId: event.sessionId })
      .catch(() => undefined); // fail-open: a lost ack only ends the capture early; the encoder's result decides the clip
    const at = event.metadata.timestamp;
    if (at === undefined) return;
    captured++;
    const frame = Buffer.from(event.data, 'base64');
    start ??= at;
    if (last) write(last.frame, framesOnGrid(start, last.at, at, TRAILER_CLIP_FPS));
    last = { frame, at };
  });
  try {
    await client.send('Page.startScreencast', { format: 'jpeg', quality: FRAME_JPEG_QUALITY });
  } catch (error) {
    encoder.kill('SIGKILL');
    await client.detach().catch(() => undefined); // fail-open: the start error below is the one to report
    throw error;
  }

  return {
    async stop() {
      // fail-open: a page that already closed has stopped sending frames; the encoder's exit status decides the clip.
      await client.send('Page.stopScreencast').catch(() => undefined); // fail-open: see above
      await client.detach().catch(() => undefined); // fail-open: see above
      // The last frame stays on screen until capture stopped.
      if (last && start !== undefined) write(last.frame, Math.max(1, framesOnGrid(start, last.at, Date.now() / 1000, TRAILER_CLIP_FPS)));
      encoder.stdin.end();
      const timer = setTimeout(() => encoder.kill('SIGKILL'), ENCODER_DRAIN_TIMEOUT_MS);
      const code = await exited.finally(() => clearTimeout(timer));
      if (code !== 0) throw new Error(`Gameplay encoder failed (${code}): ${stderr.slice(-800)}`);
      if (!written) throw new Error('The browser sent no gameplay frames');
      return { frames: written, captured };
    },
  };
}

/**
 * Adds a clip's captured audio to its single-pass video without encoding the video again. Returns whether the audio
 * was added; on failure the video becomes the clip without audio, as the previous encoder fell back to.
 */
export async function muxTrailerClipAudio(options: {
  ffmpeg: string; cwd: string; video: string; audio: string | null; output: string;
  execute: (command: string, args: string[], cwd: string, timeoutMs: number) => Promise<{ code: number | null; stderr: string }>;
}): Promise<boolean> {
  if (options.audio) {
    const muxed = await options.execute(options.ffmpeg, [
      '-y', '-i', options.video, '-i', options.audio, '-map', '0:v:0', '-map', '1:a:0', '-t', String(TRAILER_CLIP_SECONDS),
      '-c:v', 'copy', '-c:a', 'aac', '-b:a', '128k', '-shortest', '-movflags', '+faststart', options.output,
    ], options.cwd, ENCODER_DRAIN_TIMEOUT_MS);
    if (!muxed.code) return true;
  }
  await rename(options.video, options.output);
  return false;
}
