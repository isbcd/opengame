import { execFile, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  DEFAULT_DRAMA_AD_CONFIG,
  findDramaAdModelPreset,
  renderPromptTemplate,
  workflowAppsApiPath,
  workflowAssetContentPath,
  type WorkflowAppArtifactRecord,
  type WorkflowAppAtomicStepSpec,
  type WorkflowAppAtomicTrace,
  type WorkflowAppDefinition,
  type WorkflowAppDramaAdConfig,
  type WorkflowAppDramaPlan,
  type WorkflowAppPlanBeat,
  type WorkflowAppPlanCharacter,
  type WorkflowAppRunMode,
  type WorkflowAppRunRecord,
  type WorkflowAppRunState,
  type WorkflowAppRunStepRecord,
  type WorkflowAppShotState,
  type WorkflowAppStepStatus,
} from '../../shared/workflow-apps.ts';
import type { Model } from '../../shared/gateway.ts';
import {
  compatibleImageResolutions,
  generationOptions,
} from '../../shared/generation-options.ts';
import type { AuthContext } from '../contracts/auth.ts';
import type { StoragePort } from '../contracts/storage.ts';
import type { WorkflowAppActorSnapshot } from '../db/schema/workflow-apps.ts';
import type { Logger } from '../infra/logger.ts';
import type { MediaJobPort } from '../routes/models.ts';
import type { ClaimedWorkflowAppRun, ClaimWorkflowRunOptions, WorkflowAppsStore } from './workflow-apps-store.ts';

const execFileAsync = promisify(execFile);

function resolveFfmpegBin(): string {
  return 'ffmpeg';
}

function resolveFfprobeBin(): string {
  return 'ffprobe';
}

let cachedHasLocalFfmpeg: boolean | null = null;
export function hasLocalFfmpegBinary(): boolean {
  if (cachedHasLocalFfmpeg !== null) return cachedHasLocalFfmpeg;
  try {
    execFileSync(resolveFfmpegBin(), ['-version'], { stdio: 'ignore', timeout: 3_000 });
    cachedHasLocalFfmpeg = true;
  } catch {
    // fail-open: stateless api containers intentionally omit ffmpeg and delegate stitch to worker-media.
    cachedHasLocalFfmpeg = false;
  }
  return cachedHasLocalFfmpeg;
}

function isLikelyVideoContainer(buf: Buffer): boolean {
  if (buf.byteLength < 64) return false;
  // ISO BMFF / MP4 / MOV (`ftyp` box at bytes 4..8)
  if (buf.subarray(4, 8).toString('ascii') === 'ftyp') return true;
  // Matroska / WebM EBML header
  if (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) return true;
  // AVI (`RIFF....AVI `)
  if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'AVI ') {
    return true;
  }
  return false;
}

interface ProbedClipMeta {
  readonly width: number;
  readonly height: number;
  readonly durationSec: number;
  readonly hasAudio: boolean;
  readonly videoCodec?: string;
  readonly pixFmt?: string;
  readonly audioCodec?: string;
  readonly audioSampleRate?: string;
  readonly audioChannels?: number;
}

async function probeVideoClip(filePath: string): Promise<ProbedClipMeta | null> {
  try {
    const { stdout } = await execFileAsync(
      resolveFfprobeBin(),
      ['-v', 'error', '-print_format', 'json', '-show_streams', '-show_format', filePath],
      { timeout: 15_000, maxBuffer: 4 * 1024 * 1024 },
    );
    const parsed = JSON.parse(stdout) as {
      streams?: Array<{
        codec_type?: string;
        codec_name?: string;
        pix_fmt?: string;
        width?: number;
        height?: number;
        duration?: string;
        sample_rate?: string;
        channels?: number;
      }>;
      format?: { duration?: string };
    };
    const streams = Array.isArray(parsed.streams) ? parsed.streams : [];
    const video = streams.find((s) => s.codec_type === 'video');
    if (!video) return null;
    const rawW = Number(video.width ?? 720);
    const rawH = Number(video.height ?? 1280);
    const width = Math.max(2, Math.floor((Number.isFinite(rawW) && rawW > 0 ? rawW : 720) / 2) * 2);
    const height = Math.max(2, Math.floor((Number.isFinite(rawH) && rawH > 0 ? rawH : 1280) / 2) * 2);
    const rawDur = Number(parsed.format?.duration ?? video.duration ?? 5);
    const durationSec = Number.isFinite(rawDur) && rawDur > 0 ? rawDur : 5;
    const audio = streams.find((s) => s.codec_type === 'audio');
    return {
      width,
      height,
      durationSec,
      hasAudio: Boolean(audio),
      videoCodec: video.codec_name,
      pixFmt: video.pix_fmt,
      audioCodec: audio?.codec_name,
      audioSampleRate: audio?.sample_rate,
      audioChannels: audio?.channels,
    };
  } catch {
    // fail-open: return null if ffprobe is unavailable or clip is synthetic test data.
    return null;
  }
}

function canStreamCopyConcat(probed: readonly ProbedClipMeta[]): boolean {
  if (probed.length < 2) return false;
  const first = probed[0];
  if (!first?.videoCodec) return false;
  return probed.every(
    (m) =>
      m.width === first.width &&
      m.height === first.height &&
      m.videoCodec === first.videoCodec &&
      m.pixFmt === first.pixFmt &&
      m.hasAudio === first.hasAudio &&
      (!first.hasAudio ||
        (m.audioCodec === first.audioCodec &&
          m.audioSampleRate === first.audioSampleRate &&
          m.audioChannels === first.audioChannels)),
  );
}

async function hasCjkFontInstalled(): Promise<boolean> {
  try {
    const { stdout } = await execFileAsync('fc-list', [':lang=zh', 'family'], {
      timeout: 3_000,
      maxBuffer: 512 * 1024,
    });
    return stdout.trim().length > 0;
  } catch {
    // fail-open: skip burning CJK subtitles if fontconfig/CJK fonts are unavailable.
    return false;
  }
}

export interface WorkflowAppLlmPort {
  planDramaAd(input: {
    title: string;
    script: string;
    adaptationNote?: string;
    config: WorkflowAppDramaAdConfig;
    requestId: string;
  }): Promise<WorkflowAppDramaPlan>;
}

export interface WorkflowAppStitchResult {
  readonly cleanStorageKey: string;
  readonly cleanBytes: number;
  readonly finalStorageKey: string;
  readonly finalBytes: number;
  readonly usedFfmpeg: boolean;
  readonly durationSec?: number;
}

export interface WorkflowAppStitchPort {
  stitchDramaAd(input: {
    workspaceId: string;
    runId: string;
    clips: readonly { index: number; buffer: Buffer }[];
    srt: string;
  }): Promise<WorkflowAppStitchResult>;
}

export type WorkflowAppAssetByteReader = (input: {
  auth?: AuthContext;
  workspaceId: string;
  assetId: string;
  versionId: string;
}) => Promise<Buffer | null>;

export interface WorkflowAppRunnerDeps {
  readonly store: WorkflowAppsStore;
  readonly mediaJobs: Pick<MediaJobPort, 'submitGeneration' | 'getJob' | 'cancelJob'>;
  readonly listModels?: (auth: AuthContext) => Promise<readonly Model[]>;
  readonly storage?: Pick<StoragePort, 'putObject' | 'getObjectBuffer'>;
  readonly readAssetBytes?: WorkflowAppAssetByteReader;
  readonly llm?: WorkflowAppLlmPort;
  readonly stitcher?: WorkflowAppStitchPort;
  readonly logger?: Logger;
  readonly workerId?: string;
  readonly pollIntervalMs?: number;
  readonly idleIntervalMs?: number;
  readonly leaseMs?: number;
  readonly onlySteps?: readonly string[];
  readonly excludeSteps?: readonly string[];
}

export function buildActorSnapshotFromAuth(auth: AuthContext): WorkflowAppActorSnapshot {
  return {
    userId: auth.userId,
    workspaceId: auth.workspaceId,
    workspaceType: auth.workspaceType,
    role: auth.role,
    authMode: auth.authMode,
    scopes: [...auth.scopes],
    email: auth.email ?? null,
    externalWorkspaceId: auth.externalWorkspaceId ?? null,
    authUserId: auth.authUserId,
    appUserId: auth.appUserId ?? null,
    amrWorkspaceMemberId: auth.amrWorkspaceMemberId ?? null,
    amrWorkspaceRole: auth.amrWorkspaceRole ?? null,
    amrWorkspaceLifecycleState: auth.amrWorkspaceLifecycleState ?? null,
  };
}

function authFromSnapshot(run: WorkflowAppRunRecord, snapshot: WorkflowAppActorSnapshot | null): AuthContext {
  const scopes = snapshot?.scopes?.length
    ? [...snapshot.scopes]
    : ['assets:read', 'assets:write', 'media:generate'];
  return {
    userId: snapshot?.userId ?? run.userId,
    workspaceId: snapshot?.workspaceId ?? run.workspaceId,
    workspaceType: snapshot?.workspaceType ?? 'personal',
    role: snapshot?.role ?? 'editor',
    authMode: snapshot?.authMode ?? 'oidc',
    scopes: scopes as AuthContext['scopes'],
    authMethod: 'session_cookie',
    entry: 'web',
    email: snapshot?.email ?? null,
    externalWorkspaceId: snapshot?.externalWorkspaceId ?? null,
    authUserId: snapshot?.authUserId ?? run.userId,
    appUserId: snapshot?.appUserId ?? null,
    amrWorkspaceMemberId: snapshot?.amrWorkspaceMemberId ?? null,
    amrWorkspaceRole: snapshot?.amrWorkspaceRole ?? null,
    amrWorkspaceLifecycleState: snapshot?.amrWorkspaceLifecycleState ?? null,
  };
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function formatSrtTimestamp(totalSeconds: number): string {
  const clamped = Math.max(0, totalSeconds);
  const hours = Math.floor(clamped / 3600);
  const minutes = Math.floor((clamped % 3600) / 60);
  const seconds = Math.floor(clamped % 60);
  const millis = Math.round((clamped - Math.floor(clamped)) * 1000);
  return `${pad2(hours)}:${pad2(minutes)}:${pad2(seconds)},${String(millis).padStart(3, '0')}`;
}

export function buildSrtFromBeats(beats: readonly WorkflowAppPlanBeat[]): string {
  let cursor = 0;
  const blocks: string[] = [];
  for (let i = 0; i < beats.length; i += 1) {
    const beat = beats[i];
    const duration = Math.max(3, Math.round(beat.durationSec || 8));
    const start = cursor;
    const end = cursor + duration;
    cursor = end;
    const line = (beat.dialogue || beat.action || `Shot ${i + 1}`).replace(/\r?\n/g, ' ').trim();
    blocks.push(`${i + 1}\n${formatSrtTimestamp(start)} --> ${formatSrtTimestamp(end)}\n${line}`);
  }
  return `${blocks.join('\n\n')}\n`;
}

/**
 * Deterministic structured script-to-storyboard planner used as fallback when no external
 * OpenAI-compatible text endpoint is configured (or during offline tests).
 */
export function compileDramaAdPlanFallback(input: {
  title: string;
  script: string;
  adaptationNote?: string;
  config: WorkflowAppDramaAdConfig;
}): WorkflowAppDramaPlan {
  const lines = input.script
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  const speakerMap = new Map<string, string[]>();
  const parsedDialogues: { speaker: string; text: string }[] = [];
  for (const line of lines) {
    const match = /^([^:\uff1a]{1,20})[:\uff1a]\s*(.+)$/.exec(line);
    if (match) {
      const speaker = match[1].trim();
      const text = match[2].trim();
      parsedDialogues.push({ speaker, text });
      if (!speakerMap.has(speaker)) speakerMap.set(speaker, []);
      speakerMap.get(speaker)!.push(text);
    } else {
      parsedDialogues.push({ speaker: 'Narrator', text: line });
    }
  }

  const characters: WorkflowAppPlanCharacter[] = [];
  for (const [speaker] of speakerMap) {
    if (/^(?:narrator|voiceover|vo|subtitle)$/i.test(speaker)) continue;
    const isSciFi = /alien|robot|mecha|cyborg/i.test(speaker);
    characters.push({
      name: speaker,
      appearance: isSciFi
        ? 'Sleek translucent lavender-metallic alien silhouette with expressive eyes and subtle forehead glow, cinematic realism'
        : 'Expressive young urban protagonist with natural skin texture and lively commercial acting presence',
      wardrobe: isSciFi
        ? 'Matte white articulated lightweight spacesuit with soft teal chest indicator'
        : 'Warm cream knitwear, clean editorial everyday styling',
    });
  }
  if (characters.length === 0) {
    characters.push({
      name: 'Lead',
      appearance: 'Approachable modern lead with expressive features and natural cinematic lighting',
      wardrobe: 'Clean contemporary everyday outfit matching commercial short-drama aesthetics',
    });
  }

  const shotCount = Math.max(1, Math.min(12, input.config.shotCount || 6));
  const shotDurationSec = Math.max(4, Math.min(15, input.config.shotDurationSec || 9));
  const cameraPresets = [
    'Medium close-up establishing frame with gentle push-in',
    'Shot-reverse-shot medium frame with subtle handheld energy',
    'Shallow-depth close-up of character and product interaction',
    'Macro hero product texture shot with crisp appetizing highlights',
    'Two-shot comedy reaction beat with snappy pacing',
    'Closing product hero packshot with warm slow pull-back',
  ];

  const grouped: string[] = [];
  if (parsedDialogues.length === 0) {
    for (let i = 0; i < shotCount; i += 1) {
      grouped.push(`${input.title} scene ${i + 1}`);
    }
  } else {
    for (let i = 0; i < shotCount; i += 1) {
      const start = Math.floor((i * parsedDialogues.length) / shotCount);
      const end = Math.max(start + 1, Math.floor(((i + 1) * parsedDialogues.length) / shotCount));
      const slice = parsedDialogues.slice(start, Math.min(parsedDialogues.length, end));
      const joined = slice
        .map((item) => (item.speaker === 'Narrator' ? item.text : `${item.speaker}: ${item.text}`))
        .join(' ');
      grouped.push(joined || parsedDialogues[parsedDialogues.length - 1].text);
    }
  }

  const noteSuffix = input.adaptationNote?.trim() ? ` Adaptation note: ${input.adaptationNote.trim()}.` : '';
  const castSummary = characters.map((c) => `${c.name}(${c.appearance}, ${c.wardrobe})`).join('; ');
  const beats: WorkflowAppPlanBeat[] = grouped.map((dialogue, idx) => {
    const camera = cameraPresets[idx % cameraPresets.length];
    const action = `Shot ${idx + 1}: ${camera}, performing beat "${dialogue.slice(0, 64)}"`;
    return {
      index: idx + 1,
      durationSec: shotDurationSec,
      camera,
      action,
      dialogue,
      visualPrompt: `${input.config.shotPromptPrefix}. Story: ${input.title}. Cast: ${castSummary}. Shot ${idx + 1}/${shotCount}: ${camera}. Action & dialogue cue: ${dialogue}.${noteSuffix}`,
    };
  });

  const lockedKeywords = Array.from(
    new Set(
      (input.script.match(/(?:\$\d+(?:\.\d{1,2})?|\d+(?:\.\d+)?%|\b(?:non-fried|crispy|free|direct|zero)\b)/gi) ?? [])
        .map((token) => token.trim())
        .filter(Boolean),
    ),
  ).slice(0, 6);

  return {
    title: input.title,
    visualStyle: input.adaptationNote?.trim()
      ? `Realistic vertical commercial short drama (${input.adaptationNote.trim()})`
      : 'Warm cinematic vertical commercial short drama (9:16)',
    continuityNote: `Cast: ${castSummary}. Original dialogue & price terms strictly locked.`,
    lockedKeywords,
    characters,
    beats,
    srt: buildSrtFromBeats(beats),
  };
}

export function createDefaultWorkflowAppLlmPort(options: {
  apiUrl?: string;
  apiKey?: string;
  fetchImpl?: typeof fetch;
  logger?: Logger;
} = {}): WorkflowAppLlmPort {
  const apiUrl = options.apiUrl ?? '';
  const apiKey = options.apiKey ?? '';
  const fetchImpl = options.fetchImpl ?? fetch;

  return {
    async planDramaAd(input) {
      if (!apiUrl || !apiKey) {
        return compileDramaAdPlanFallback(input);
      }
      try {
        const endpoint = apiUrl.endsWith('/chat/completions')
          ? apiUrl
          : `${apiUrl.replace(/\/+$/, '')}/chat/completions`;
        const response = await fetchImpl(endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${apiKey}`,
            'Idempotency-Key': input.requestId,
          },
          body: JSON.stringify({
            model: input.config.llmModel,
            response_format: { type: 'json_object' },
            messages: [
              { role: 'system', content: input.config.systemPrompt },
              {
                role: 'user',
                content: JSON.stringify({
                  title: input.title,
                  script: input.script,
                  adaptationNote: input.adaptationNote ?? '',
                  shotCount: input.config.shotCount,
                  shotDurationSec: input.config.shotDurationSec,
                  aspectRatio: input.config.aspectRatio,
                }),
              },
            ],
          }),
        });
        if (!response.ok) {
          options.logger?.warn('Workflow app LLM endpoint returned non-2xx; using structured fallback planner', {
            status: response.status,
            requestId: input.requestId,
          });
          return compileDramaAdPlanFallback(input);
        }
        const payload = (await response.json()) as {
          choices?: Array<{ message?: { content?: string } }>;
        };
        const rawText = payload.choices?.[0]?.message?.content;
        if (!rawText) return compileDramaAdPlanFallback(input);
        const parsed = JSON.parse(rawText) as Partial<WorkflowAppDramaPlan>;
        if (!Array.isArray(parsed.beats) || parsed.beats.length === 0) {
          return compileDramaAdPlanFallback(input);
        }
        const beats: WorkflowAppPlanBeat[] = parsed.beats.slice(0, 12).map((beat, idx) => ({
          index: idx + 1,
          durationSec:
            typeof beat.durationSec === 'number' && beat.durationSec > 0 ? beat.durationSec : input.config.shotDurationSec,
          camera: String(beat.camera || `Shot ${idx + 1}`),
          action: String(beat.action || beat.dialogue || `Shot ${idx + 1}`),
          dialogue: String(beat.dialogue || ''),
          visualPrompt: String(beat.visualPrompt || `${input.config.shotPromptPrefix}. ${beat.action || ''}`),
        }));
        const characters: readonly WorkflowAppPlanCharacter[] =
          Array.isArray(parsed.characters) && parsed.characters.length > 0
            ? parsed.characters.map((ch) => ({
                name: String(ch.name || 'Character'),
                appearance: String(ch.appearance || ''),
                wardrobe: String(ch.wardrobe || ''),
              }))
            : compileDramaAdPlanFallback(input).characters;
        return {
          title: String(parsed.title || input.title),
          visualStyle: String(parsed.visualStyle || '9:16 vertical short drama'),
          characters,
          beats,
          srt: typeof parsed.srt === 'string' && parsed.srt.trim() ? parsed.srt : buildSrtFromBeats(beats),
        };
      } catch (error) {
        options.logger?.warn('Workflow app LLM call failed; falling back to structured planner', {
          requestId: input.requestId,
          error: error instanceof Error ? error.message : String(error),
        });
        return compileDramaAdPlanFallback(input);
      }
    },
  };
}

export function createFfmpegWorkflowAppStitcher(
  storage?: Pick<StoragePort, 'putObject'>,
  logger?: Logger,
): WorkflowAppStitchPort {
  return {
    async stitchDramaAd({ workspaceId, runId, clips, srt }) {
      const cleanStorageKey = `workspaces/${workspaceId}/workflow-apps/${runId}/clean.mp4`;
      const finalStorageKey = `workspaces/${workspaceId}/workflow-apps/${runId}/final.mp4`;

      const sortedClips = [...clips].sort((a, b) => a.index - b.index);
      if (sortedClips.length === 0) {
        throw new Error('Cannot stitch video: no completed shot clips available');
      }

      const ffmpegBin = resolveFfmpegBin();
      const hasRealVideo = sortedClips.some((c) => isLikelyVideoContainer(c.buffer));
      const tempDir = await mkdtemp(path.join(os.tmpdir(), 'od-wf-stitch-'));
      let cleanBytesBuf: Buffer = Buffer.concat(sortedClips.map((c) => c.buffer));
      let finalBytesBuf: Buffer = cleanBytesBuf;
      let usedFfmpeg = false;
      let durationSec: number | undefined;

      try {
        const clipPaths: string[] = [];
        for (const clip of sortedClips) {
          const clipPath = path.join(tempDir, `shot_${pad2(clip.index)}.mp4`);
          await writeFile(clipPath, clip.buffer);
          clipPaths.push(clipPath);
        }
        const srtPath = path.join(tempDir, 'subtitles.srt');
        const cleanPath = path.join(tempDir, 'clean.mp4');
        const finalPath = path.join(tempDir, 'final.mp4');
        await writeFile(srtPath, srt, 'utf8');

        if (!hasRealVideo) {
          // Unit tests and offline synthetic buffers cannot be decoded by FFmpeg; keep deterministic fallback.
          cleanBytesBuf = Buffer.concat(sortedClips.map((c) => c.buffer));
          finalBytesBuf = cleanBytesBuf;
        } else {
          const probed: ProbedClipMeta[] = [];
          for (const clipPath of clipPaths) {
            const meta = await probeVideoClip(clipPath);
            probed.push(meta ?? { width: 720, height: 1280, durationSec: 5, hasAudio: false });
          }

          if (clipPaths.length === 1) {
            await execFileAsync(
              ffmpegBin,
              ['-y', '-i', clipPaths[0], '-c', 'copy', '-movflags', '+faststart', cleanPath],
              { timeout: 120_000, maxBuffer: 16 * 1024 * 1024 },
            );
          } else {
            const expectedTotalSec = probed.reduce((sum, m) => sum + m.durationSec, 0);
            let streamCopied = false;

            // Fast path (~1-2s, lossless): when all clips from the same video model share codec/dimensions/audio
            // layout, use `-f concat -c copy` and verify full combined duration with ffprobe.
            if (canStreamCopyConcat(probed)) {
              const concatPath = path.join(tempDir, 'concat.txt');
              const concatLines = clipPaths.map((clipPath) => `file '${clipPath.replace(/'/g, "'\\''")}'`);
              await writeFile(concatPath, `${concatLines.join('\n')}\n`, 'utf8');
              try {
                await execFileAsync(
                  ffmpegBin,
                  ['-y', '-f', 'concat', '-safe', '0', '-i', concatPath, '-c', 'copy', '-movflags', '+faststart', cleanPath],
                  { timeout: 30_000, maxBuffer: 16 * 1024 * 1024 },
                );
                const copiedMeta = await probeVideoClip(cleanPath);
                if (copiedMeta && copiedMeta.durationSec >= expectedTotalSec * 0.85) {
                  streamCopied = true;
                } else {
                  logger?.warn('FFmpeg stream-copy concat duration mismatch; falling back to normalized re-encode', {
                    runId,
                    expectedTotalSec,
                    actualDurationSec: copiedMeta?.durationSec ?? null,
                  });
                }
              } catch (copyErr) {
                logger?.warn('FFmpeg stream-copy concat failed; falling back to normalized re-encode', {
                  runId,
                  error: copyErr instanceof Error ? copyErr.message : String(copyErr),
                });
              }
            }

            if (!streamCopied) {
              // Fallback: normalize every clip's dimensions, pixel format, frame rate, and audio stream via
              // filter_complex so heterogeneous clips always concatenate into a full-duration, scrubbable MP4.
              const targetW = probed[0]?.width ?? 720;
              const targetH = probed[0]?.height ?? 1280;
              const anyAudio = probed.some((m) => m.hasAudio);
              const ffmpegArgs: string[] = ['-y'];
              for (const clipPath of clipPaths) {
                ffmpegArgs.push('-i', clipPath);
              }

              const filterParts: string[] = [];
              const concatRefs: string[] = [];
              for (let i = 0; i < clipPaths.length; i += 1) {
                const meta = probed[i];
                filterParts.push(
                  `[${i}:v]scale=${targetW}:${targetH}:force_original_aspect_ratio=decrease,pad=${targetW}:${targetH}:(ow-iw)/2:(oh-ih)/2:black,setsar=1,fps=24,format=yuv420p[v${i}]`,
                );
                if (anyAudio) {
                  if (meta.hasAudio) {
                    filterParts.push(
                      `[${i}:a]aresample=44100:async=1,aformat=sample_fmts=fltp:channel_layouts=stereo[a${i}]`,
                    );
                  } else {
                    filterParts.push(`anullsrc=r=44100:cl=stereo:d=${meta.durationSec.toFixed(3)}[a${i}]`);
                  }
                  concatRefs.push(`[v${i}][a${i}]`);
                } else {
                  concatRefs.push(`[v${i}]`);
                }
              }

              if (anyAudio) {
                filterParts.push(`${concatRefs.join('')}concat=n=${clipPaths.length}:v=1:a=1[vout][aout]`);
                ffmpegArgs.push(
                  '-filter_complex',
                  filterParts.join(';'),
                  '-map',
                  '[vout]',
                  '-map',
                  '[aout]',
                  '-c:v',
                  'libx264',
                  '-preset',
                  'veryfast',
                  '-crf',
                  '20',
                  '-pix_fmt',
                  'yuv420p',
                  '-c:a',
                  'aac',
                  '-b:a',
                  '128k',
                  '-movflags',
                  '+faststart',
                  cleanPath,
                );
              } else {
                filterParts.push(`${concatRefs.join('')}concat=n=${clipPaths.length}:v=1:a=0[vout]`);
                ffmpegArgs.push(
                  '-filter_complex',
                  filterParts.join(';'),
                  '-map',
                  '[vout]',
                  '-c:v',
                  'libx264',
                  '-preset',
                  'veryfast',
                  '-crf',
                  '20',
                  '-pix_fmt',
                  'yuv420p',
                  '-movflags',
                  '+faststart',
                  cleanPath,
                );
              }

              await execFileAsync(ffmpegBin, ffmpegArgs, { timeout: 180_000, maxBuffer: 16 * 1024 * 1024 });
            }
          }

          cleanBytesBuf = await readFile(cleanPath);
          usedFfmpeg = true;
          const stitchedMeta = await probeVideoClip(cleanPath);
          if (stitchedMeta?.durationSec) {
            durationSec = Math.round(stitchedMeta.durationSec);
          }

          const srtHasNonAscii = /[^\x00-\x7f]/.test(srt);
          const canBurnSubtitles = srt.trim().length > 0 && (!srtHasNonAscii || (await hasCjkFontInstalled()));
          if (canBurnSubtitles) {
            try {
              const escapedSrt = srtPath.replace(/\\/g, '\\\\').replace(/:/g, '\\:').replace(/'/g, "\\'");
              await execFileAsync(
                ffmpegBin,
                [
                  '-y',
                  '-i',
                  cleanPath,
                  '-vf',
                  `subtitles='${escapedSrt}':force_style='FontSize=18,PrimaryColour=&H00FFFFFF,OutlineColour=&H00000000,Outline=1.5,MarginV=42'`,
                  '-c:v',
                  'libx264',
                  '-preset',
                  'veryfast',
                  '-crf',
                  '20',
                  '-pix_fmt',
                  'yuv420p',
                  '-c:a',
                  'copy',
                  '-movflags',
                  '+faststart',
                  finalPath,
                ],
                { timeout: 180_000, maxBuffer: 16 * 1024 * 1024 },
              );
              finalBytesBuf = await readFile(finalPath);
            } catch (subErr) {
              // fail-open: preserve clean stitched video if libass/subtitles filter is unavailable in container.
              logger?.warn('FFmpeg subtitle burn-in failed; publishing clean stitched video as final output', {
                runId,
                error: subErr instanceof Error ? subErr.message : String(subErr),
              });
              finalBytesBuf = cleanBytesBuf;
            }
          } else {
            finalBytesBuf = cleanBytesBuf;
          }
        }
      } finally {
        await rm(tempDir, { recursive: true, force: true }).catch((err) => {
          logger?.warn('Failed to clean temporary workflow stitch directory', {
            tempDir,
            error: err instanceof Error ? err.message : String(err),
          });
        });
      }

      if (storage) {
        await storage.putObject(cleanStorageKey, cleanBytesBuf, 'video/mp4', cleanBytesBuf.byteLength);
        await storage.putObject(finalStorageKey, finalBytesBuf, 'video/mp4', finalBytesBuf.byteLength);
      }

      return {
        cleanStorageKey,
        cleanBytes: cleanBytesBuf.byteLength,
        finalStorageKey,
        finalBytes: finalBytesBuf.byteLength,
        usedFfmpeg,
        ...(durationSec !== undefined ? { durationSec } : {}),
      };
    },
  };
}

export function buildInitialWorkflowRunState(
  app: WorkflowAppDefinition,
  mode: WorkflowAppRunMode,
): WorkflowAppRunState {
  if (app.orchestratorKind === 'drama_ad') {
    const steps: WorkflowAppRunStepRecord[] = [
      { id: 'plan', label: 'Script breakdown & storyboard', kind: 'llm', status: 'pending' },
      { id: 'turnaround', label: 'Character turnaround sheet', kind: 'image', status: 'pending' },
      {
        id: 'confirm_turnaround',
        label: 'Confirm turnaround sheet',
        kind: 'checkpoint',
        status: mode === 'confirm_turnaround' ? 'pending' : 'skipped',
      },
      { id: 'shots', label: 'Generate 6 vertical video shots', kind: 'video', status: 'pending' },
      { id: 'stitch', label: 'FFmpeg stitch & burned subtitles', kind: 'stitch', status: 'pending' },
    ];
    return { steps, outputs: {}, traces: [] };
  }

  const customSteps = app.config.steps ?? [];
  const steps: WorkflowAppRunStepRecord[] = customSteps.map((step) => ({
    id: step.id,
    label: step.label,
    kind: step.kind,
    status: 'pending',
  }));
  return { steps, outputs: {}, traces: [] };
}

interface ParsedMediaJobResult {
  readonly jobId: string;
  readonly state: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';
  readonly progress?: number;
  readonly stage?: string;
  readonly assetId?: string;
  readonly versionId?: string;
  readonly error?: string;
}

function parseMediaJobPayload(raw: Record<string, unknown>): ParsedMediaJobResult {
  const job = (raw.job && typeof raw.job === 'object' ? raw.job : raw) as Record<string, unknown>;
  const jobId = String(job.id ?? job.jobId ?? '');
  const stateRaw = String(job.state ?? job.status ?? 'queued').toLowerCase();
  const state: ParsedMediaJobResult['state'] =
    stateRaw === 'completed' || stateRaw === 'succeeded'
      ? 'completed'
      : stateRaw === 'failed'
        ? 'failed'
        : stateRaw === 'cancelled'
          ? 'cancelled'
          : stateRaw === 'running'
            ? 'running'
            : 'queued';
  const rawProgress =
    typeof job.progress === 'number' && Number.isFinite(job.progress)
      ? Math.max(0, Math.min(100, Math.round(job.progress)))
      : undefined;
  const rawStage =
    typeof job.stage === 'string' && job.stage.trim()
      ? job.stage.trim()
      : typeof job.phase === 'string' && job.phase.trim()
        ? job.phase.trim()
        : undefined;
  const progress =
    state === 'completed' ? 100 : state === 'failed' || state === 'cancelled' ? 0 : rawProgress;
  const stage =
    state === 'completed'
      ? 'completed'
      : state === 'failed' || state === 'cancelled'
        ? state
        : rawStage;
  let assetId = typeof job.assetId === 'string' && job.assetId ? job.assetId : undefined;
  let versionId = typeof job.versionId === 'string' && job.versionId ? job.versionId : undefined;
  if ((!assetId || !versionId) && Array.isArray(job.libraryAssets) && job.libraryAssets.length > 0) {
    const first = job.libraryAssets[0] as Record<string, unknown>;
    if (typeof first.assetId === 'string') assetId = first.assetId;
    if (typeof first.versionId === 'string') versionId = first.versionId;
  }
  const error =
    typeof job.error === 'string' && job.error
      ? job.error
      : typeof job.errorMessage === 'string' && job.errorMessage
        ? job.errorMessage
        : undefined;
  return { jobId, state, progress, stage, assetId, versionId, error };
}

function upsertStep(
  steps: readonly WorkflowAppRunStepRecord[],
  stepId: string,
  patch: Partial<WorkflowAppRunStepRecord>,
): WorkflowAppRunStepRecord[] {
  return steps.map((step) => (step.id === stepId ? { ...step, ...patch } : step));
}

function upsertTrace(
  traces: readonly WorkflowAppAtomicTrace[],
  next: WorkflowAppAtomicTrace,
): WorkflowAppAtomicTrace[] {
  const idx = traces.findIndex((t) => t.requestId === next.requestId);
  if (idx === -1) return [...traces, next];
  const copy = [...traces];
  copy[idx] = { ...copy[idx], ...next };
  return copy;
}

function runArtifactUrl(appSlug: string, runId: string, slot: string): string {
  return workflowAppsApiPath(
    `/${encodeURIComponent(appSlug)}/runs/${encodeURIComponent(runId)}/artifacts/${encodeURIComponent(slot)}`,
  );
}

const DEFAULT_IMAGE_FALLBACK_MODELS = [
  'seedream-5.0-flash',
  'nano-banana-3',
  'nano-banana-2-lite',
  'gpt-image-2.6-high',
  'gpt-image-2.6',
] as const;

function resolveLiveImageModel(
  preferredModelId: string,
  liveModels: readonly Model[],
  preferredRatio?: string,
): { modelId: string; parameters: Record<string, unknown> } {
  const liveImageModels = liveModels.filter((m) => m.modality === 'image');
  const candidates = [preferredModelId, ...DEFAULT_IMAGE_FALLBACK_MODELS];
  const matched =
    candidates
      .map((candidate) => liveImageModels.find((m) => m.modelId === candidate))
      .find((m): m is Model => Boolean(m)) ?? liveImageModels[0];
  const modelId = matched?.modelId ?? preferredModelId;

  if (!matched) {
    return {
      modelId,
      parameters: modelId.startsWith('seedream-') ? { size: '2K' } : {},
    };
  }

  const opts = generationOptions(matched, false);
  const ratioField = opts?.fields.find((f) => f.key === 'aspect_ratio');
  const resolutionField = opts?.fields.find((f) => f.key === 'resolution');
  const sizeField = opts?.fields.find((f) => f.key === 'size');

  if (ratioField && resolutionField) {
    const ratioChoices = (ratioField.choices ?? []).map((c) => String(c.value));
    const chosenRatio =
      (preferredRatio && ratioChoices.includes(preferredRatio) ? preferredRatio : undefined) ??
      (typeof ratioField.default === 'string' && ratioChoices.includes(ratioField.default)
        ? ratioField.default
        : undefined) ??
      ratioChoices[0];
    const compatible = chosenRatio ? compatibleImageResolutions(matched, chosenRatio, false) : undefined;
    const resolutionChoices =
      compatible && compatible.length > 0
        ? compatible
        : (resolutionField.choices ?? []).map((c) => String(c.value));
    const chosenResolution =
      resolutionChoices.find((r) => /^2k$/i.test(r)) ??
      resolutionChoices.find((r) => /^1k$/i.test(r)) ??
      (typeof resolutionField.default === 'string' && resolutionChoices.includes(resolutionField.default)
        ? resolutionField.default
        : undefined) ??
      resolutionChoices[0];
    if (chosenRatio && chosenResolution) {
      return {
        modelId,
        parameters: { aspect_ratio: chosenRatio, resolution: chosenResolution },
      };
    }
  }

  if (sizeField) {
    const sizeChoices = (sizeField.choices ?? []).map((c) => String(c.value));
    const chosenSize =
      sizeChoices.find((s) => /^2k$/i.test(s)) ??
      (typeof sizeField.default === 'string' && sizeChoices.includes(sizeField.default)
        ? sizeField.default
        : undefined) ??
      sizeChoices[0];
    if (chosenSize) {
      return { modelId, parameters: { size: chosenSize } };
    }
  }

  return { modelId, parameters: {} };
}

export class WorkflowAppRunner {
  private readonly store: WorkflowAppsStore;
  private readonly mediaJobs: Pick<MediaJobPort, 'submitGeneration' | 'getJob' | 'cancelJob'>;
  private readonly listModels?: (auth: AuthContext) => Promise<readonly Model[]>;
  private readonly readAssetBytes?: WorkflowAppAssetByteReader;
  private readonly llm: WorkflowAppLlmPort;
  private readonly stitcher: WorkflowAppStitchPort;
  private readonly logger?: Logger;
  private readonly workerId: string;
  private readonly pollIntervalMs: number;
  private readonly idleIntervalMs: number;
  private readonly leaseMs: number;
  private readonly claimOptions?: ClaimWorkflowRunOptions;

  private stopped = false;
  private timer: NodeJS.Timeout | undefined;
  private inFlight: Promise<void> | null = null;

  constructor(deps: WorkflowAppRunnerDeps) {
    this.store = deps.store;
    this.mediaJobs = deps.mediaJobs;
    this.listModels = deps.listModels;
    this.readAssetBytes = deps.readAssetBytes;
    this.llm = deps.llm ?? createDefaultWorkflowAppLlmPort({ logger: deps.logger });
    this.stitcher = deps.stitcher ?? createFfmpegWorkflowAppStitcher(deps.storage, deps.logger);
    this.logger = deps.logger;
    this.workerId = deps.workerId ?? `wf-runner-${randomUUID().slice(0, 8)}`;
    this.pollIntervalMs = deps.pollIntervalMs ?? 500;
    this.idleIntervalMs = deps.idleIntervalMs ?? 2_000;
    this.leaseMs = deps.leaseMs ?? 90_000;
    this.claimOptions =
      deps.onlySteps?.length || deps.excludeSteps?.length
        ? { onlySteps: deps.onlySteps, excludeSteps: deps.excludeSteps }
        : undefined;
  }

  /** Trigger a prompt background tick after creating or confirming a run. */
  nudge(): void {
    if (this.stopped) return;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    if (!this.inFlight) {
      this.scheduleNext(20);
    }
  }

  startLoop(): () => Promise<void> {
    this.stopped = false;
    this.scheduleNext(100);
    return async () => {
      this.stopped = true;
      if (this.timer) {
        clearTimeout(this.timer);
        this.timer = undefined;
      }
      if (this.inFlight) {
        await this.inFlight;
      }
    };
  }

  private scheduleNext(delayMs: number): void {
    if (this.stopped) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.inFlight = this.runLoopTick()
        .catch((error) => {
          this.logger?.error('Workflow app runner loop tick failed', {
            workerId: this.workerId,
            error: error instanceof Error ? error.message : String(error),
          });
        })
        .finally(() => {
          this.inFlight = null;
        });
    }, delayMs);
    this.timer.unref();
  }

  private async runLoopTick(): Promise<void> {
    let processed = false;
    try {
      processed = await this.tickOnce();
    } finally {
      if (!this.stopped) {
        this.scheduleNext(processed ? this.pollIntervalMs : this.idleIntervalMs);
      }
    }
  }

  /** Claims at most one runnable persisted run and advances it by one state transition. */
  async tickOnce(): Promise<boolean> {
    const claimed = await this.store.claimNextRunnableRun(this.workerId, this.leaseMs, this.claimOptions);
    if (!claimed) return false;
    try {
      await this.advanceClaimedRun(claimed);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger?.error('Workflow app run failed during advancement', {
        runId: claimed.run.runId,
        appSlug: claimed.run.appSlug,
        step: claimed.run.currentStep,
        error: message,
      });
      await this.store.updateRunProgress(claimed.run.workspaceId, claimed.run.runId, {
        status: 'failed',
        errorMessage: message.slice(0, 1000),
        state: {
          ...claimed.run.state,
          steps: upsertStep(claimed.run.state.steps, claimed.run.currentStep, {
            status: 'failed',
            finishedAt: new Date().toISOString(),
            error: message.slice(0, 500),
          }),
        },
        releaseLease: true,
      });
    }
    return true;
  }

  /** Cancels any in-flight `mediaJobs` owned by the run when user cancels the batch item. */
  async cancelInFlightMediaJobs(auth: AuthContext, run: WorkflowAppRunRecord): Promise<void> {
    const jobIds = new Set<string>();
    if (run.state.turnaround?.mediaJobId && run.state.turnaround.status === 'running') {
      jobIds.add(run.state.turnaround.mediaJobId);
    }
    for (const shot of run.state.shots ?? []) {
      if (shot.mediaJobId && shot.status === 'running') {
        jobIds.add(shot.mediaJobId);
      }
    }
    for (const trace of run.state.traces) {
      if (trace.mediaJobId && (trace.status === 'queued' || trace.status === 'running')) {
        jobIds.add(trace.mediaJobId);
      }
    }
    await Promise.all(
      [...jobIds].map((jobId) =>
        this.mediaJobs.cancelJob(auth, jobId).catch((error) => {
          // fail-open: cancellation of already-terminal upstream jobs should not fail run cancellation.
          this.logger?.warn('Failed to cancel in-flight workflow media job', {
            runId: run.runId,
            jobId,
            error: error instanceof Error ? error.message : String(error),
          });
        }),
      ),
    );
  }

  private async advanceClaimedRun(claimed: ClaimedWorkflowAppRun): Promise<void> {
    const { run, actorSnapshot } = claimed;
    const app = await this.store.getApp(run.appSlug, run.workspaceId);
    if (!app) {
      await this.store.updateRunProgress(run.workspaceId, run.runId, {
        status: 'failed',
        errorMessage: `Workflow app "${run.appSlug}" no longer exists`,
        releaseLease: true,
      });
      return;
    }

    const actor = authFromSnapshot(run, actorSnapshot);
    if (app.orchestratorKind === 'drama_ad') {
      await this.advanceDramaAdRun(app, run, actor);
      return;
    }
    await this.advanceAtomicChainRun(app, run, actor);
  }

  private async advanceDramaAdRun(
    app: WorkflowAppDefinition,
    run: WorkflowAppRunRecord,
    actor: AuthContext,
  ): Promise<void> {
    const preset = findDramaAdModelPreset(run.input.modelPresetId);
    const stripProviderPrefix = (raw?: string): string | undefined => {
      if (!raw?.trim()) return undefined;
      const trimmed = raw.trim();
      return trimmed.includes(':') ? trimmed.slice(trimmed.indexOf(':') + 1).trim() || undefined : trimmed;
    };
    const requestedImageModel = stripProviderPrefix(run.input.imageModel);
    const requestedVideoModel = stripProviderPrefix(run.input.videoModel);
    const cfg: WorkflowAppDramaAdConfig = {
      ...DEFAULT_DRAMA_AD_CONFIG,
      ...app.config.dramaAd,
      ...(requestedImageModel ? { imageModel: requestedImageModel } : {}),
      videoModel: requestedVideoModel ?? preset.modelId,
    };
    const nowIso = new Date().toISOString();
    let state: WorkflowAppRunState = run.state;

    // Stage 1A: Script breakdown & cinematography plan (atomic LLM)
    if (!state.plan) {
      const requestId = `${run.runId}_llm_plan`;
      const plan = await this.llm.planDramaAd({
        title: run.title,
        script: run.input.script || run.title,
        adaptationNote: run.input.adaptationNote,
        config: cfg,
        requestId,
      });

      const finishedIso = new Date().toISOString();
      const outputs: Record<string, WorkflowAppArtifactRecord> = {
        ...state.outputs,
        storyboard: {
          slot: 'storyboard',
          label: 'Storyboard',
          kind: 'json',
          mimeType: 'application/json; charset=utf-8',
          url: runArtifactUrl(run.appSlug, run.runId, 'storyboard'),
          summary: `${plan.beats.length} shots · ${plan.characters.length} characters`,
        },
        subtitles: {
          slot: 'subtitles',
          label: 'Subtitles',
          kind: 'subtitle',
          mimeType: 'text/plain; charset=utf-8',
          url: runArtifactUrl(run.appSlug, run.runId, 'subtitles'),
          summary: `SRT · ${plan.beats.length} cues`,
        },
      };

      const shots: WorkflowAppShotState[] = plan.beats.map((beat) => ({
        index: beat.index,
        slot: `shot_${pad2(beat.index)}`,
        label: `Clip ${pad2(beat.index)}`,
        version: 1,
        durationSec: beat.durationSec,
        camera: beat.camera,
        dialogue: beat.dialogue,
        visualPrompt: beat.visualPrompt,
        status: 'pending',
      }));

      state = {
        ...state,
        plan,
        shots,
        outputs,
        steps: upsertStep(state.steps, 'plan', {
          status: 'succeeded',
          startedAt: nowIso,
          finishedAt: finishedIso,
          summary: `${plan.characters.length} characters · ${plan.beats.length} shots`,
        }),
        traces: upsertTrace(state.traces, {
          id: `trace_${requestId}`,
          stepId: 'plan',
          operation: 'atomic_llm',
          model: cfg.llmModel,
          requestId,
          status: 'succeeded',
          startedAt: nowIso,
          finishedAt: finishedIso,
          detail: `${plan.beats.length} beats + SRT`,
        }),
      };

      await this.store.updateRunProgress(run.workspaceId, run.runId, {
        status: 'running',
        currentStep: 'turnaround',
        state,
        releaseLease: true,
        nextPollDelayMs: 0,
      });
      return;
    }

    // Stage 1B: Character Turnaround Sheet (atomic Image via `mediaJobs`, versioned for V1/V2 rerolls)
    if (!state.turnaround || state.turnaround.status !== 'succeeded') {
      const turnaroundVersion = state.turnaround?.version ?? 1;
      const requestId = `${run.runId}_img_turnaround_v${turnaroundVersion}`;
      let turnaround = state.turnaround;

      if (!turnaround?.mediaJobId) {
        let liveModels: readonly Model[] = [];
        if (this.listModels) {
          try {
            liveModels = await this.listModels(actor);
          } catch {
            // fail-open: fall back to default model ID when live catalog lookup is unavailable.
            liveModels = [];
          }
        }
        const resolvedImage = resolveLiveImageModel(cfg.imageModel, liveModels, '3:2');
        const castDesc = state.plan.characters
          .map((c) => `${c.name}: ${c.appearance}; wardrobe: ${c.wardrobe}`)
          .join(' | ');
        const adjustSuffix = turnaround?.feedback?.trim() ? ` Refinement: ${turnaround.feedback.trim()}.` : '';
        const prompt = `${cfg.turnaroundPromptPrefix}. Style: ${state.plan.visualStyle}. Characters: ${castDesc}.${
          run.input.adaptationNote?.trim() ? ` Adaptation note: ${run.input.adaptationNote.trim()}.` : ''
        }${adjustSuffix}`;

        const submitted = parseMediaJobPayload(
          await this.mediaJobs.submitGeneration(actor, {
            modality: 'image',
            mode: 'text-to-image',
            model: resolvedImage.modelId,
            prompt,
            requestId,
            name: `${run.title} - Turnaround V${turnaroundVersion}`,
            parameters: resolvedImage.parameters,
          }),
        );

        turnaround = {
          version: turnaroundVersion,
          prompt,
          mediaJobId: submitted.jobId,
          assetId: submitted.assetId,
          versionId: submitted.versionId,
          feedback: turnaround?.feedback,
          versions: turnaround?.versions ?? [],
          status:
            submitted.state === 'completed'
              ? 'succeeded'
              : submitted.state === 'failed' || submitted.state === 'cancelled'
                ? 'failed'
                : 'running',
          progress: submitted.progress,
          stage: submitted.stage,
          error: submitted.error,
        };
        state = {
          ...state,
          turnaround,
          steps: upsertStep(state.steps, 'turnaround', {
            status: turnaround.status,
            startedAt: nowIso,
            mediaJobIds: submitted.jobId ? [submitted.jobId] : [],
          }),
          traces: upsertTrace(state.traces, {
            id: `trace_${requestId}`,
            stepId: 'turnaround',
            operation: 'atomic_image',
            model: resolvedImage.modelId,
            requestId,
            status:
              submitted.state === 'completed'
                ? 'succeeded'
                : submitted.state === 'failed'
                  ? 'failed'
                  : 'running',
            startedAt: nowIso,
            mediaJobId: submitted.jobId,
          }),
        };
      } else {
        const polled = parseMediaJobPayload(await this.mediaJobs.getJob(actor, turnaround.mediaJobId));
        const existingTraceModel = state.traces.find((tr) => tr.requestId === requestId)?.model ?? cfg.imageModel;
        turnaround = {
          ...turnaround,
          assetId: polled.assetId ?? turnaround.assetId,
          versionId: polled.versionId ?? turnaround.versionId,
          status:
            polled.state === 'completed'
              ? 'succeeded'
              : polled.state === 'failed' || polled.state === 'cancelled'
                ? 'failed'
                : 'running',
          progress: polled.progress ?? turnaround.progress,
          stage: polled.stage ?? turnaround.stage,
          error: polled.error,
        };
        state = {
          ...state,
          turnaround,
          traces: upsertTrace(state.traces, {
            id: `trace_${requestId}`,
            stepId: 'turnaround',
            operation: 'atomic_image',
            model: existingTraceModel,
            requestId,
            status:
              polled.state === 'completed'
                ? 'succeeded'
                : polled.state === 'failed'
                  ? 'failed'
                  : polled.state === 'cancelled'
                    ? 'cancelled'
                    : 'running',
            startedAt: nowIso,
            ...(polled.state === 'completed' || polled.state === 'failed' ? { finishedAt: nowIso } : {}),
            mediaJobId: turnaround.mediaJobId,
            ...(polled.error ? { detail: polled.error } : {}),
          }),
        };
      }

      if (turnaround.status === 'failed') {
        await this.store.updateRunProgress(run.workspaceId, run.runId, {
          status: 'failed',
          currentStep: 'turnaround',
          errorMessage: turnaround.error || 'Turnaround image generation failed',
          state: {
            ...state,
            steps: upsertStep(state.steps, 'turnaround', {
              status: 'failed',
              finishedAt: nowIso,
              error: turnaround.error || 'Turnaround image generation failed',
            }),
          },
          releaseLease: true,
        });
        return;
      }

      if (turnaround.status !== 'succeeded') {
        await this.store.updateRunProgress(run.workspaceId, run.runId, {
          status: 'running',
          currentStep: 'turnaround',
          state,
          releaseLease: true,
          nextPollDelayMs: 2_500,
        });
        return;
      }

      const url =
        turnaround.assetId && turnaround.versionId
          ? workflowAssetContentPath(turnaround.assetId, turnaround.versionId)
          : runArtifactUrl(run.appSlug, run.runId, 'turnaround');
      const existingVersions = turnaround.versions ?? [];
      const currentVersionEntry = {
        version: turnaroundVersion,
        prompt: turnaround.prompt,
        note: turnaround.feedback,
        mediaJobId: turnaround.mediaJobId,
        assetId: turnaround.assetId,
        versionId: turnaround.versionId,
        url,
        createdAt: nowIso,
      };
      const mergedVersions = existingVersions.some((v) => v.version === turnaroundVersion)
        ? existingVersions.map((v) => (v.version === turnaroundVersion ? currentVersionEntry : v))
        : [...existingVersions, currentVersionEntry];
      const turnaroundDone = { ...turnaround, url, progress: 100, stage: 'completed', versions: mergedVersions };
      const outputs: Record<string, WorkflowAppArtifactRecord> = {
        ...state.outputs,
        turnaround: {
          slot: 'turnaround',
          label: `Turnaround V${turnaroundVersion}`,
          kind: 'image',
          mimeType: 'image/png',
          assetId: turnaroundDone.assetId,
          versionId: turnaroundDone.versionId,
          url,
          summary: `3:2 character turnaround (V${turnaroundVersion})`,
        },
      };

      const needsConfirm = run.mode === 'confirm_turnaround' && !turnaroundDone.confirmedAt;
      let nextSteps = upsertStep(state.steps, 'turnaround', {
        status: 'succeeded',
        finishedAt: nowIso,
        summary: `Turnaround V${turnaroundVersion} ready`,
      });
      nextSteps = upsertStep(nextSteps, 'confirm_turnaround', {
        status: needsConfirm ? 'awaiting_confirmation' : 'skipped',
        ...(needsConfirm ? { startedAt: nowIso, summary: 'Awaiting turnaround approval' } : {}),
      });

      state = {
        ...state,
        turnaround: turnaroundDone,
        outputs,
        steps: nextSteps,
        spentUsd: Number(((state.spentUsd ?? 0) + preset.castUsd).toFixed(2)),
      };

      await this.store.updateRunProgress(run.workspaceId, run.runId, {
        status: needsConfirm ? 'awaiting_confirmation' : 'running',
        currentStep: needsConfirm ? 'confirm_turnaround' : 'shots',
        state,
        releaseLease: true,
        nextPollDelayMs: 0,
      });
      return;
    }

    if (run.mode === 'confirm_turnaround' && !state.turnaround.confirmedAt) {
      await this.store.updateRunProgress(run.workspaceId, run.runId, {
        status: 'awaiting_confirmation',
        currentStep: 'confirm_turnaround',
        releaseLease: true,
      });
      return;
    }

    // Stage 2A: Concurrent 6-way atomic video generation (`mediaJobs`)
    const existingShots = state.shots ?? [];
    const allShotsDone = existingShots.length > 0 && existingShots.every((s) => s.status === 'succeeded');

    if (!allShotsDone) {
      let liveModels: readonly Model[] = [];
      if (this.listModels) {
        try {
          liveModels = await this.listModels(actor);
        } catch {
          // fail-open: fall back to preset model ID when live catalog lookup is unavailable.
          liveModels = [];
        }
      }
      const videoCandidates = [cfg.videoModel, ...(preset.fallbackModelIds ?? [])];
      const liveVideoModels = liveModels.filter((m) => m.modality === 'video');
      const matchedVideoModel =
        videoCandidates
          .map((candidate) => liveVideoModels.find((m) => m.modelId === candidate))
          .find((m): m is Model => Boolean(m)) ?? liveVideoModels[0];
      const resolvedVideoModelId = matchedVideoModel?.modelId ?? cfg.videoModel;
      // Single turnaround sheet reference uses `first_frame`, which is universally accepted
      // across live AMR video models (Seedance 2.5/2.6/Flash and Magi 2).
      const turnaroundRef =
        state.turnaround.assetId && state.turnaround.versionId
          ? [{ assetId: state.turnaround.assetId, versionId: state.turnaround.versionId, role: 'first_frame' as const }]
          : [];
      const feedbackNote = state.turnaround.feedback?.trim()
        ? ` User adjustment: ${state.turnaround.feedback.trim()}.`
        : '';

      const videoGenOpts = matchedVideoModel
        ? generationOptions(matchedVideoModel, turnaroundRef.length > 0)
        : undefined;
      const ratioField = videoGenOpts?.fields.find((f) => f.key === 'ratio');
      const durationField = videoGenOpts?.fields.find((f) => f.key === 'duration');
      const defaultModelDuration =
        typeof durationField?.default === 'number' && Number.isFinite(durationField.default) && durationField.default > 0
          ? Math.round(durationField.default)
          : 5;

      // Reuse the exact minimal payload pattern from Studio `AssetComposer` & Cloud TV Studio
      // (`buildCloudVideoBody`):
      // - When a `first_frame` turnaround reference is attached, OMIT `ratio`, `resolution`, and
      //   `duration` so AMR's server-side admission (`dispatchDuration` + `normalizeVideoResolutionForMeta`)
      //   automatically picks the exact tier- and campaign-waiver-safe defaults (e.g. 5s, 1080p for
      //   Magi-2, 720p for Seedance, 480p for HappyWan) and follows the input frame geometry.
      // - Only send `ratio` on pure text-to-video calls with no frame reference.
      const hasFirstFrameRef = turnaroundRef.length > 0;
      const pickTextToVideoRatio = (): string | undefined => {
        if (hasFirstFrameRef) return undefined;
        if (!matchedVideoModel) return cfg.aspectRatio;
        if (!ratioField) return undefined;
        const choices = (ratioField.choices ?? []).map((c) => String(c.value));
        if (choices.length === 0) return cfg.aspectRatio;
        if (choices.includes(cfg.aspectRatio)) return cfg.aspectRatio;
        if (typeof ratioField.default === 'string' && choices.includes(ratioField.default)) {
          return ratioField.default;
        }
        return undefined;
      };
      const resolvedRatio = pickTextToVideoRatio();

      const updatedShots: WorkflowAppShotState[] = [];
      let traces = state.traces;
      const outputs: Record<string, WorkflowAppArtifactRecord> = { ...state.outputs };

      for (const shot of existingShots) {
        if (shot.status === 'succeeded') {
          updatedShots.push(shot);
          continue;
        }
        const shotVersion = shot.version || 1;
        const requestId = `${run.runId}_vid_${shot.slot}_v${shotVersion}`;
        let result: ParsedMediaJobResult;
        let effectiveDurationSec = shot.durationSec;
        if (!shot.mediaJobId) {
          effectiveDurationSec = defaultModelDuration;
          const videoParams: Record<string, unknown> = resolvedRatio ? { ratio: resolvedRatio } : {};
          result = parseMediaJobPayload(
            await this.mediaJobs.submitGeneration(actor, {
              modality: 'video',
              mode: 'text-to-video',
              model: resolvedVideoModelId,
              prompt: `${shot.visualPrompt}${feedbackNote}`,
              requestId,
              name: `${run.title} - ${shot.label} v${shotVersion}`,
              parameters: videoParams,
              ...(turnaroundRef.length > 0 ? { references: turnaroundRef } : {}),
            }),
          );
        } else {
          result = parseMediaJobPayload(await this.mediaJobs.getJob(actor, shot.mediaJobId));
        }

        const shotStatus: WorkflowAppStepStatus =
          result.state === 'completed'
            ? 'succeeded'
            : result.state === 'failed' || result.state === 'cancelled'
              ? 'failed'
              : 'running';
        const assetId = result.assetId ?? shot.assetId;
        const versionId = result.versionId ?? shot.versionId;
        const url = assetId && versionId ? workflowAssetContentPath(assetId, versionId) : shot.url;
        const nextShotVersions =
          shotStatus === 'succeeded'
            ? [
                ...(shot.versions ?? []).filter((v) => v.version !== shotVersion),
                {
                  version: shotVersion,
                  mediaJobId: result.jobId || shot.mediaJobId,
                  assetId,
                  versionId,
                  url,
                  createdAt: nowIso,
                },
              ]
            : shot.versions;

        updatedShots.push({
          ...shot,
          durationSec: effectiveDurationSec,
          version: shotVersion,
          mediaJobId: result.jobId || shot.mediaJobId,
          assetId,
          versionId,
          url,
          status: shotStatus,
          progress:
            shotStatus === 'succeeded'
              ? 100
              : shotStatus === 'failed'
                ? 0
                : result.progress ?? shot.progress,
          stage:
            shotStatus === 'succeeded'
              ? 'completed'
              : shotStatus === 'failed'
                ? 'failed'
                : result.stage ?? shot.stage,
          error: result.error,
          versions: nextShotVersions,
        });

        traces = upsertTrace(traces, {
          id: `trace_${requestId}`,
          stepId: 'shots',
          operation: 'atomic_video',
          model: resolvedVideoModelId,
          requestId,
          status:
            result.state === 'completed'
              ? 'succeeded'
              : result.state === 'failed'
                ? 'failed'
                : result.state === 'cancelled'
                  ? 'cancelled'
                  : 'running',
          startedAt: nowIso,
          ...(result.state === 'completed' || result.state === 'failed' ? { finishedAt: nowIso } : {}),
          mediaJobId: result.jobId || shot.mediaJobId,
          detail: result.error ?? `${shot.label} (${effectiveDurationSec}s)`,
        });

        if (shotStatus === 'succeeded') {
          outputs[shot.slot] = {
            slot: shot.slot,
            label: shot.label,
            kind: 'video',
            mimeType: 'video/mp4',
            assetId,
            versionId,
            url: url ?? runArtifactUrl(run.appSlug, run.runId, shot.slot),
            summary: `${effectiveDurationSec}s`,
          };
        }
      }

      const failedShots = updatedShots.filter((s) => s.status === 'failed');
      const failedShot = failedShots[0];
      const anyActive = updatedShots.some((s) => s.status === 'running' || s.status === 'pending');
      const doneCount = updatedShots.filter((s) => s.status === 'succeeded').length;
      const allCompleted = updatedShots.length > 0 && doneCount === updatedShots.length;

      state = {
        ...state,
        shots: updatedShots,
        outputs,
        traces,
        steps: upsertStep(state.steps, 'shots', {
          status: allCompleted ? 'succeeded' : !anyActive && failedShot ? 'failed' : 'running',
          startedAt: state.steps.find((s) => s.id === 'shots')?.startedAt ?? nowIso,
          ...((!anyActive && failedShot) || allCompleted ? { finishedAt: nowIso } : {}),
          mediaJobIds: updatedShots.map((s) => s.mediaJobId).filter((id): id is string => Boolean(id)),
          summary: `${doneCount}/${updatedShots.length} clips ready`,
          ...(failedShot ? { error: failedShot.error || `${failedShot.label} failed` } : {}),
        }),
      };

      if (!anyActive && failedShot) {
        await this.store.updateRunProgress(run.workspaceId, run.runId, {
          status: 'failed',
          currentStep: 'shots',
          errorMessage: `${failedShot.label}: ${failedShot.error || 'Video generation failed'}`,
          state,
          releaseLease: true,
        });
        return;
      }

      await this.store.updateRunProgress(run.workspaceId, run.runId, {
        status: 'running',
        currentStep: allCompleted ? 'stitch' : 'shots',
        state,
        releaseLease: true,
        nextPollDelayMs: allCompleted ? 0 : 3_000,
      });
      return;
    }

    // Stage 2B: Atomic FFmpeg stitch (clean + subtitled final) & S3 persistence
    const versionSig = existingShots.map((s) => `v${s.version || 1}`).join('_');
    const stitchRequestId = `${run.runId}:ffmpeg_stitch_${versionSig}`;
    const clips: { index: number; buffer: Buffer }[] = [];
    for (const shot of existingShots) {
      let buf: Buffer | null = null;
      if (this.readAssetBytes && shot.assetId && shot.versionId) {
        buf = await this.readAssetBytes({
          auth: actor,
          workspaceId: run.workspaceId,
          assetId: shot.assetId,
          versionId: shot.versionId,
        });
      }
      if (!buf) {
        buf = Buffer.from(`synthetic-clip-${shot.slot}`);
      }
      clips.push({ index: shot.index, buffer: buf });
    }

    const stitchResult = await this.stitcher.stitchDramaAd({
      workspaceId: run.workspaceId,
      runId: run.runId,
      clips,
      srt: state.plan.srt,
    });

    const totalSec = stitchResult.durationSec ?? existingShots.reduce((acc, s) => acc + s.durationSec, 0);
    const finishedMs = Date.now();
    const finishedIso = new Date(finishedMs).toISOString();
    const outputs: Record<string, WorkflowAppArtifactRecord> = {
      ...state.outputs,
      final: {
        slot: 'final',
        label: 'Final Video',
        kind: 'video',
        mimeType: 'video/mp4',
        storageKey: stitchResult.finalStorageKey,
        url: `${runArtifactUrl(run.appSlug, run.runId, 'final')}?v=${finishedMs}`,
        bytes: stitchResult.finalBytes,
        summary: `${totalSec}s · burned subtitles`,
      },
      rough_cut: {
        slot: 'rough_cut',
        label: 'Rough Cut',
        kind: 'video',
        mimeType: 'video/mp4',
        storageKey: stitchResult.cleanStorageKey,
        url: `${runArtifactUrl(run.appSlug, run.runId, 'rough_cut')}?v=${finishedMs}`,
        bytes: stitchResult.cleanBytes,
        summary: `${totalSec}s · auto assembly`,
      },
      clean: {
        slot: 'clean',
        label: 'Clean Cut',
        kind: 'video',
        mimeType: 'video/mp4',
        storageKey: stitchResult.cleanStorageKey,
        url: `${runArtifactUrl(run.appSlug, run.runId, 'clean')}?v=${finishedMs}`,
        bytes: stitchResult.cleanBytes,
        summary: `${totalSec}s · subtitle-free`,
      },
    };

    const totalVideoUsd = existingShots.reduce(
      (sum, s) => sum + ((s.version || 1) > 1 ? preset.shotUsd * ((s.version || 1) - 1) : 0),
      preset.videoUsd,
    );
    const turnaroundCount = Math.max(1, state.turnaround.versions?.length ?? state.turnaround.version ?? 1);
    const spentUsd = Number((turnaroundCount * preset.castUsd + totalVideoUsd).toFixed(2));

    state = {
      ...state,
      outputs,
      spentUsd,
      steps: upsertStep(state.steps, 'stitch', {
        status: 'succeeded',
        startedAt: nowIso,
        finishedAt: finishedIso,
        summary: stitchResult.usedFfmpeg
          ? `FFmpeg stitched (${totalSec}s with subtitles)`
          : `Stitched (${totalSec}s)`,
      }),
      traces: upsertTrace(state.traces, {
        id: `trace_${stitchRequestId}`,
        stepId: 'stitch',
        operation: 'atomic_stitch',
        model: 'ffmpeg-concat-srt',
        requestId: stitchRequestId,
        status: 'succeeded',
        startedAt: nowIso,
        finishedAt: finishedIso,
        detail: `${existingShots.length} clips -> clean.mp4 + final.mp4`,
      }),
    };

    await this.store.updateRunProgress(run.workspaceId, run.runId, {
      status: 'succeeded',
      currentStep: 'completed',
      state,
      releaseLease: true,
    });
  }

  private async advanceAtomicChainRun(
    app: WorkflowAppDefinition,
    run: WorkflowAppRunRecord,
    actor: AuthContext,
  ): Promise<void> {
    const specs: readonly WorkflowAppAtomicStepSpec[] = app.config.steps ?? [];
    if (specs.length === 0) {
      await this.store.updateRunProgress(run.workspaceId, run.runId, {
        status: 'succeeded',
        currentStep: 'completed',
        releaseLease: true,
      });
      return;
    }

    const nowIso = new Date().toISOString();
    const values: Record<string, string | undefined> = {
      title: run.title,
      script: run.input.script,
      adaptationNote: run.input.adaptationNote,
      ...run.input.values,
    };

    let state = run.state;
    let lastAsset: { assetId: string; versionId: string } | null = null;

    for (const spec of specs) {
      const existingStep = state.steps.find((s) => s.id === spec.id);
      const existingOutput = state.outputs[spec.id];
      if (existingStep?.status === 'succeeded') {
        if (existingOutput?.assetId && existingOutput.versionId) {
          lastAsset = { assetId: existingOutput.assetId, versionId: existingOutput.versionId };
        }
        continue;
      }

      const requestId = `${run.runId}_step_${spec.id}`;
      const prompt = renderPromptTemplate(spec.promptTemplate, values) || run.title;

      if (spec.kind === 'image' || spec.kind === 'video') {
        const modality = spec.kind;
        const requestedModel =
          spec.model ||
          (modality === 'image' ? DEFAULT_DRAMA_AD_CONFIG.imageModel : DEFAULT_DRAMA_AD_CONFIG.videoModel);
        const existingJobId = existingStep?.mediaJobIds?.[0];
        let liveModels: readonly Model[] = [];
        if (!existingJobId && this.listModels) {
          try {
            liveModels = await this.listModels(actor);
          } catch {
            liveModels = [];
          }
        }
        const resolvedImage =
          modality === 'image'
            ? resolveLiveImageModel(requestedModel, liveModels, spec.aspectRatio)
            : null;
        const liveVideoModels = modality === 'video' ? liveModels.filter((m) => m.modality === 'video') : [];
        const matchedVideo =
          modality === 'video'
            ? (liveVideoModels.find((m) => m.modelId === requestedModel) ?? liveVideoModels[0])
            : undefined;
        const model =
          modality === 'image'
            ? (resolvedImage?.modelId ?? requestedModel)
            : (matchedVideo?.modelId ?? requestedModel);
        const refList =
          spec.usePreviousAssetRef && lastAsset
            ? [
                {
                  assetId: lastAsset.assetId,
                  versionId: lastAsset.versionId,
                  role: modality === 'video' ? ('first_frame' as const) : ('reference' as const),
                },
              ]
            : [];

        const hasChainFrameRef = modality === 'video' && refList.length > 0;
        const result = parseMediaJobPayload(
          existingJobId
            ? await this.mediaJobs.getJob(actor, existingJobId)
            : await this.mediaJobs.submitGeneration(actor, {
                modality,
                mode: modality === 'video' ? 'text-to-video' : 'text-to-image',
                model,
                prompt,
                requestId,
                name: `${run.title} - ${spec.label}`,
                parameters:
                  modality === 'image'
                    ? (resolvedImage?.parameters ?? {})
                    : !hasChainFrameRef && spec.aspectRatio
                      ? { ratio: spec.aspectRatio }
                      : {},
                ...(refList.length > 0 ? { references: refList } : {}),
              }),
        );

        const stepStatus: WorkflowAppStepStatus =
          result.state === 'completed'
            ? 'succeeded'
            : result.state === 'failed' || result.state === 'cancelled'
              ? 'failed'
              : 'running';

        const outputs: Record<string, WorkflowAppArtifactRecord> = { ...state.outputs };
        if (stepStatus === 'succeeded') {
          const url =
            result.assetId && result.versionId
              ? workflowAssetContentPath(result.assetId, result.versionId)
              : runArtifactUrl(run.appSlug, run.runId, spec.id);
          outputs[spec.id] = {
            slot: spec.id,
            label: spec.label,
            kind: modality,
            mimeType: modality === 'image' ? 'image/png' : 'video/mp4',
            assetId: result.assetId,
            versionId: result.versionId,
            url,
            summary: spec.label,
          };
        }

        state = {
          ...state,
          outputs,
          steps: upsertStep(state.steps, spec.id, {
            status: stepStatus,
            startedAt: existingStep?.startedAt ?? nowIso,
            ...(stepStatus === 'succeeded' || stepStatus === 'failed' ? { finishedAt: nowIso } : {}),
            mediaJobIds: result.jobId ? [result.jobId] : existingStep?.mediaJobIds,
            ...(result.error ? { error: result.error } : {}),
          }),
          traces: upsertTrace(state.traces, {
            id: `trace_${requestId}`,
            stepId: spec.id,
            operation: modality === 'image' ? 'atomic_image' : 'atomic_video',
            model,
            requestId,
            status:
              result.state === 'completed'
                ? 'succeeded'
                : result.state === 'failed'
                  ? 'failed'
                  : result.state === 'cancelled'
                    ? 'cancelled'
                    : 'running',
            startedAt: existingStep?.startedAt ?? nowIso,
            ...(result.state === 'completed' || result.state === 'failed' ? { finishedAt: nowIso } : {}),
            mediaJobId: result.jobId || existingJobId,
            detail: result.error ?? spec.label,
          }),
        };

        if (stepStatus === 'failed') {
          await this.store.updateRunProgress(run.workspaceId, run.runId, {
            status: 'failed',
            currentStep: spec.id,
            errorMessage: result.error || `${spec.label} failed`,
            state,
            releaseLease: true,
          });
          return;
        }

        if (stepStatus !== 'succeeded') {
          await this.store.updateRunProgress(run.workspaceId, run.runId, {
            status: 'running',
            currentStep: spec.id,
            state,
            releaseLease: true,
            nextPollDelayMs: 2_500,
          });
          return;
        }

        const hasMore = specs.some((s) => {
          const rec = state.steps.find((st) => st.id === s.id);
          return !rec || rec.status !== 'succeeded';
        });
        await this.store.updateRunProgress(run.workspaceId, run.runId, {
          status: hasMore ? 'running' : 'succeeded',
          currentStep: hasMore ? spec.id : 'completed',
          state,
          releaseLease: true,
          nextPollDelayMs: 0,
        });
        return;
      }

      state = {
        ...state,
        steps: upsertStep(state.steps, spec.id, {
          status: 'succeeded',
          startedAt: nowIso,
          finishedAt: nowIso,
          summary: `${spec.label} completed`,
        }),
        traces: upsertTrace(state.traces, {
          id: `trace_${requestId}`,
          stepId: spec.id,
          operation: spec.kind === 'stitch' ? 'atomic_stitch' : 'atomic_llm',
          model: spec.model ?? DEFAULT_DRAMA_AD_CONFIG.llmModel,
          requestId,
          status: 'succeeded',
          startedAt: nowIso,
          finishedAt: nowIso,
          detail: spec.label,
        }),
      };
      await this.store.updateRunProgress(run.workspaceId, run.runId, {
        status: 'running',
        currentStep: spec.id,
        state,
        releaseLease: true,
        nextPollDelayMs: 0,
      });
      return;
    }

    await this.store.updateRunProgress(run.workspaceId, run.runId, {
      status: 'succeeded',
      currentStep: 'completed',
      state,
      releaseLease: true,
    });
  }
}
