import { chatHeaders, submissionConflict, type ChatSubmission } from '../../../../shared/chat-submission';
import { AcceptedChatOutsideScope } from '../../utils/chatResponseScope';
// Draws a game hero with the account's image models, through the same asset-library generation the
// Assets page uses (no film project needed). The picture comes back as a small transparent PNG data URL
// that fits a postMessage to the game and browser storage.
import { assetMediaUrl } from '../../../../shared/asset-library';
import { gameFetch } from '../../gameHostBoundary/api';
import type { AssetReference } from '../../../../shared/asset-library';
import { modelReferenceLimit, type GenerationJob, type Model, type ProviderState } from '../../../../shared/gateway';
import type { HeroAiSubject, HeroAiView } from '../../../../shared/game-contract';
import { assetRequest } from '../assetClient';
import { loadGateway } from '../gatewayClient';
import { generationAccountPrompt } from '../imageMenuModels';

/** Models tried first: the first draws on a transparent background, the others are fast fallbacks. */
const PREFERRED = ['account:gpt-image-2.6-flare', 'account:seedream-5.0-flash', 'account:nano-banana-2-lite'];
const POLL_MS = 1500;
/** Past this the drawing is reported as timed out; the job itself may still finish in the asset library. */
export const HERO_DRAW_TIMEOUT_MS = 180_000;

export type HeroDrawAccount = 'sign-in' | 'upgrade' | undefined;
export type HeroDrawModel = Pick<Model, 'id' | 'provider' | 'modelId' | 'mode' | 'generationOptions'> & Partial<Pick<Model, 'modality' | 'supportsImageReference' | 'maxInputImages' | 'nativeOptions'>>;
export type HeroDrawResult = { hero: string; model: string; jobId: string; durationMs: number };
export class HeroDrawError extends Error {
  constructor(
    readonly reason: 'no_model' | 'failed' | 'timeout' | 'cancelled' | 'unreadable', message?: string,
    /** True only when the provider confirmed the task failed without producing a picture, so drawing again cannot charge twice. */
    readonly retrySafe = false,
    /** The picture the model did produce, when only reading it back failed: read it again instead of drawing again. */
    readonly saved?: AssetReference,
    /** A job whose picture was produced but not saved yet (`savePending`): save it with `recoverPicture`, never draw again. */
    readonly unsavedJobId?: string,
    /** A job still running when the wait gave up: wait on it again with `resumePicture`, never submit another. */
    readonly runningJobId?: string,
    /** The service's error code for a failed job (e.g. `insufficient_balance`), so callers can show the right card. */
    readonly code?: string,
    /** For a job the service reports cancelled: when it last changed (its worker may still be finishing a picture). */
    readonly settledAt?: number,
  ) {
    super(message ?? reason);
  }
}

export type PictureRecovery = Pick<HeroDrawError, 'saved' | 'unsavedJobId' | 'runningJobId'>;

// A pending save proves a picture exists. Once the save is accepted, poll it first, keeping that proof
// until status confirms the picture is saved or still needs saving.
export function nextPictureRecovery(prior: PictureRecovery | undefined, error: HeroDrawError): PictureRecovery | undefined {
  if (error.saved || error.unsavedJobId) return error;
  if (error.runningJobId) return { runningJobId: error.runningJobId, unsavedJobId: prior?.unsavedJobId };
  if (prior?.runningJobId && !prior.unsavedJobId && error.retrySafe) return undefined;
  return prior;
}

const providerReady = (providers: ProviderState[], id: string) => providers.some(provider => provider.id === id && provider.available);

/** What stands between the player and a drawing, and the image model to use when nothing does. */
export async function heroDrawSetup(): Promise<{ account: HeroDrawAccount; model?: HeroDrawModel }> {
  // Initial account confirmation can retire the catalog mid-read. Only repeat this read, never the drawing.
  const gateway = await loadGateway().catch(error => {
    if (error?.name !== 'AbortError') throw error;
    return loadGateway();
  });
  const providers = gateway.status.providers;
  const account = generationAccountPrompt(providers);
  const images = gateway.models.filter(model => model.modality === 'image' && model.mode === 'text-to-image' && providerReady(providers, model.provider));
  const routed = gateway.status.routes.image;
  const model = PREFERRED.map(id => images.find(item => item.id === id)).find(Boolean)
    ?? images.find(item => item.id === routed)
    ?? images.find(item => item.provider === 'account')
    ?? images[0];
  return { account, model };
}

/** The sentence sent to the model: the player's words plus what makes it fit the game. */
export const viewLines: Record<HeroAiView, { game: string; pose: string }> = {
  side: { game: '2D side-view', pose: 'Side view facing right' },
  'top-down': { game: '2D top-down', pose: 'Top-down view from directly above, facing up' },
  rear: { game: '2D behind-the-player', pose: 'Seen from behind, facing away into the screen' },
  front: { game: '2D front-facing', pose: 'Front view facing the viewer' },
};
export const subjectNouns: Record<HeroAiSubject, string> = { character: 'game character', vehicle: 'game vehicle', object: 'game object' };

/**
 * The drawing request for a hero. The game's `heroAi` card says how it shows its hero (`view`) and what the hero
 * is (`subject`); without them it is a side-view character, as in the gold miner.
 */
export function heroPrompt(description: string, lookName: string, options: { view?: HeroAiView; subject?: HeroAiSubject } = {}) {
  const view = viewLines[options.view ?? 'side'] ?? viewLines.side;
  const subject = options.subject && subjectNouns[options.subject] ? options.subject : 'character';
  const noun = subjectNouns[subject];
  return [
    `A single ${noun} for a ${view.game} arcade game: ${description.trim()}.`,
    `${view.pose}, ${subject === 'object' ? 'the whole object' : 'full body'}, centered, flat cartoon style with bold dark outlines and bright colors,`,
    `matching a "${lookName}" theme. One ${subject === 'object' ? 'object' : subject === 'vehicle' ? 'vehicle' : 'character'} only, no text, no ground, no shadow, on a transparent background.`,
  ].join(' ');
}

/** Reads "16:9" or "1536x1024" as width / height. */
const ratioOf = (value: unknown) => {
  const match = typeof value === 'string' ? /^(\d+(?:\.\d+)?)\s*[:x×]\s*(\d+(?:\.\d+)?)$/.exec(value) : null;
  return match && Number(match[2]) > 0 ? Number(match[1]) / Number(match[2]) : null;
};

/**
 * The model's own options closest to what a game picture needs: a transparent background when asked for,
 * low quality (fast and cheap) and the offered aspect ratio or size nearest `ratio` (width / height).
 */
export function drawingParameters(model: HeroDrawModel, options: { transparent?: boolean; ratio?: number } = {}): Record<string, unknown> {
  const fields = model.generationOptions?.fields ?? [];
  const ratio = options.ratio ?? 1;
  const params: Record<string, unknown> = {};
  for (const field of fields) {
    const choices = field.choices ?? [];
    if (field.key === 'background' && options.transparent !== false && choices.some(choice => choice.value === 'transparent')) params.background = 'transparent';
    else if (field.key === 'quality' && choices.some(choice => choice.value === 'low')) params.quality = 'low';
    else if (field.key === 'aspect_ratio' || field.key === 'size') {
      const best = choices
        .map(choice => ({ value: choice.value, ratio: ratioOf(choice.value) }))
        .filter((choice): choice is { value: string; ratio: number } => typeof choice.value === 'string' && choice.ratio !== null)
        .sort((a, b) => Math.abs(Math.log(a.ratio / ratio)) - Math.abs(Math.log(b.ratio / ratio)))[0];
      if (best) params[field.key] = best.value;
    }
  }
  return params;
}

/** True when the model can take a picture already in the library as a style reference. */
export const takesReference = (model: HeroDrawModel) => model.modality === 'image' && modelReferenceLimit(model as Model) >= 1;

const sleep = (ms: number, signal?: AbortSignal) => new Promise<void>((resolve, reject) => {
  const timer = window.setTimeout(resolve, ms);
  signal?.addEventListener('abort', () => { window.clearTimeout(timer); reject(new HeroDrawError('cancelled')); }, { once: true });
});

/**
 * Turns the generated picture into a small PNG. When the model could not draw on a transparent
 * background, the plain background touching the edges is cleared so only the character remains.
 */
export async function heroPictureFrom(blob: Blob, maxSide = 256): Promise<string> {
  const bitmap = await createImageBitmap(blob);
  const scale = Math.min(1, maxSide / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(bitmap.width * scale));
  canvas.height = Math.max(1, Math.round(bitmap.height * scale));
  const context = canvas.getContext('2d', { willReadFrequently: true })!;
  context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close?.();
  const image = context.getImageData(0, 0, canvas.width, canvas.height);
  clearEdgeBackground(image);
  context.putImageData(image, 0, 0);
  return canvas.toDataURL('image/png');
}

/** Flood-fills from the edges through pixels close to the corner colour and makes them transparent. */
export function clearEdgeBackground(image: ImageData, tolerance = 40) {
  const { width, height, data } = image;
  const at = (x: number, y: number) => (y * width + x) * 4;
  // Already transparent at the corners: the model honoured the transparent background.
  if (data[3] < 16 && data[at(width - 1, height - 1) + 3] < 16) return;
  const [r0, g0, b0] = [data[0], data[1], data[2]];
  const near = (index: number) => Math.abs(data[index] - r0) + Math.abs(data[index + 1] - g0) + Math.abs(data[index + 2] - b0) <= tolerance * 3;
  const seen = new Uint8Array(width * height);
  const stack: number[] = [];
  for (let x = 0; x < width; x++) stack.push(x, 0, x, height - 1);
  for (let y = 0; y < height; y++) stack.push(0, y, width - 1, y);
  while (stack.length) {
    const y = stack.pop()!, x = stack.pop()!;
    if (x < 0 || y < 0 || x >= width || y >= height || seen[y * width + x]) continue;
    seen[y * width + x] = 1;
    const index = at(x, y);
    if (!near(index)) continue;
    data[index + 3] = 0;
    stack.push(x + 1, y, x - 1, y, x, y + 1, x, y - 1);
  }
}

export type DrawingOptions = { signal?: AbortSignal; submission?: ChatSubmission; current?: () => boolean };
export type DrawnPicture = { blob: Blob; saved: AssetReference; jobId: string; durationMs: number };

/**
 * Submits one picture to the account's image model, which charges the account like any media generation, and
 * waits for it. Rejects with a HeroDrawError on failure, timeout or cancellation; a refusal from the service
 * (sign-in, plan, balance) is rethrown as it came.
 */
export async function drawPicture(model: HeroDrawModel, prompt: string, options: DrawingOptions & {
  title?: string; parameters?: Record<string, unknown>; references?: AssetReference[];
} = {}): Promise<DrawnPicture> {
  const startedAt = Date.now();
  if (options.signal?.aborted) throw new HeroDrawError('cancelled');
  const submitted = await assetRequest<{ job: GenerationJob }>({
    action: 'generate', requestId: crypto.randomUUID(), modality: 'image', prompt, model: model.id, mode: model.mode,
    parameters: options.parameters ?? drawingParameters(model), ...(options.title ? { name: options.title } : {}),
    ...(options.references?.length ? { references: options.references } : {}),
  }, options.submission);
  return finishJob(submitted.job, startedAt, options);
}

/**
 * Saves a picture the model already produced but the service could not save (`savePending`), through the
 * service's own `retry_save`: no model request, nothing charged again.
 */
export async function recoverPicture(jobId: string, options: DrawingOptions = {}): Promise<DrawnPicture> {
  const startedAt = Date.now();
  if (options.signal?.aborted) throw new HeroDrawError('cancelled');
  const saved = await assetRequest<{ job: GenerationJob }>({ action: 'retry_save', jobId, requestId: crypto.randomUUID() }, options.submission);
  return finishJob(saved.job, startedAt, options);
}

/** Waits again on a job that was still running when an earlier wait timed out: no new model request. */
export async function resumePicture(jobId: string, options: DrawingOptions = {}): Promise<DrawnPicture> {
  const startedAt = Date.now();
  if (options.signal?.aborted) throw new HeroDrawError('cancelled');
  const current = await assetRequest<{ job: GenerationJob }>({ action: 'status', jobId }, options.submission);
  return finishJob(current.job, startedAt, options, jobId);
}

// Cloud status omits retryable on ordinary failures. Releasing a known job requires the generation
// failure stage and empty output lists, even if the provider explicitly allows retries.
function canRedraw(job: GenerationJob, resumedId?: string) {
  if (job.state !== 'failed' || job.remoteTerminal !== true || job.retryable === false || job.attemptKind === 'retry_save') return false;
  if (resumedId === undefined) return !job.savePending && !job.assets?.length && !job.libraryAssets?.length;
  const result = job.result;
  return job.id === resumedId && job.savePending === false && 'failureStage' in job && job.failureStage === 'generating' &&
    job.assets?.length === 0 && job.libraryAssets?.length === 0 &&
    !result?.assetId && !result?.versionId && !result?.retrySaveRequestId &&
    (!result?.libraryAssets || (Array.isArray(result.libraryAssets) && result.libraryAssets.length === 0));
}

async function finishJob(first: GenerationJob, startedAt: number, options: DrawingOptions, resumedId?: string): Promise<DrawnPicture> {
  const { signal, submission, current } = options;
  let job = first;
  while (job.state === 'queued' || job.state === 'running') {
    if (current && !current()) throw new AcceptedChatOutsideScope();
    if (Date.now() - startedAt > HERO_DRAW_TIMEOUT_MS) throw new HeroDrawError('timeout', undefined, false, undefined, undefined, job.id);
    try {
      await sleep(POLL_MS, signal);
    } catch (error) {
      if (!current || current()) void assetRequest({ action: 'cancel', jobId: job.id }, submission).catch(() => undefined);
      throw error;
    }
    if (current && !current()) throw new AcceptedChatOutsideScope();
    try {
      job = (await assetRequest<{ job: GenerationJob }>({ action: 'status', jobId: job.id }, submission)).job;
    } catch (error) {
      // The job was accepted and may still finish and be charged: keep it, so a retry waits on it instead of
      // submitting another one.
      if (error instanceof AcceptedChatOutsideScope) throw error;
      const failure = new HeroDrawError('failed', error instanceof Error ? error.message : undefined, false, undefined, undefined, job.id);
      const conflict = error as { status?: number; code?: string; current?: unknown };
      if (submissionConflict(conflict?.status ?? 0, conflict)) Object.assign(failure, { status: 409, code: conflict.code, current: conflict.current });
      throw failure;
    }
  }
  // A job cancelled after its picture was made but before it was saved still holds the picture: save it, do not redraw.
  if (job.state === 'cancelled' && job.savePending) throw new HeroDrawError('failed', job.error, false, undefined, job.id);
  if (job.state === 'cancelled') throw new HeroDrawError('cancelled', undefined, false, undefined, undefined, undefined, undefined, job.updatedAt);
  if (job.state !== 'completed') {
    throw new HeroDrawError('failed', job.error, canRedraw(job, resumedId), undefined, job.savePending ? job.id : undefined, undefined, job.errorCode);
  }
  const saved = job.libraryAssets?.[0];
  if (!saved) throw new HeroDrawError('unreadable', undefined, false, undefined, undefined, job.id);
  const ref = { assetId: saved.assetId, versionId: saved.versionId };
  return readPicture(ref, options, job.id, startedAt);
}

export async function readPicture(ref: AssetReference, { submission, current }: DrawingOptions, jobId = '', startedAt = Date.now()): Promise<DrawnPicture> {
  const headers = await chatHeaders(submission);
  if (current && !current()) throw new AcceptedChatOutsideScope();
  try {
    const url = assetMediaUrl(ref.assetId, ref.versionId);
    const response = await (submission ? gameFetch(url, { headers }) : gameFetch(url));
    if (!response.ok) {
      const data = response.status === 409 ? await response.json() : {};
      const owner = submissionConflict(response.status, data ?? {});
      if (owner) throw Object.assign(new HeroDrawError('unreadable', data.error, false, ref), { status: 409, code: data.code, current: owner });
      throw new Error(String(response.status));
    }
    const blob = await response.blob();
    if (current && !current()) throw new AcceptedChatOutsideScope();
    return { blob, saved: ref, jobId, durationMs: Date.now() - startedAt };
  } catch (error) {
    if (error instanceof AcceptedChatOutsideScope || error instanceof HeroDrawError) throw error;
    throw new HeroDrawError('unreadable', error instanceof Error ? error.message : undefined, false, ref);
  }
}

/** Recover the previous picture for this description before considering another generation. */
export async function drawHero(model: HeroDrawModel, prompt: string, options: DrawingOptions & { title?: string; recovery?: PictureRecovery } = {}): Promise<HeroDrawResult> {
  const startedAt = Date.now();
  const prior = options.recovery;
  const picture = prior?.saved ? await readPicture(prior.saved, options)
    : prior?.runningJobId ? await resumePicture(prior.runningJobId, options)
      : prior?.unsavedJobId ? await recoverPicture(prior.unsavedJobId, options)
        : await drawPicture(model, prompt, options);
  const hero = await heroPictureFrom(picture.blob).catch(() => { throw new HeroDrawError('unreadable', undefined, false, picture.saved); });
  return { hero, model: model.id, jobId: picture.jobId, durationMs: Date.now() - startedAt };
}
